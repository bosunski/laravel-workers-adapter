use std::ops::Range;

use futures_util::future::try_join_all;

use super::super::SqliteBinding;
use super::{
    DatabaseError, LogicalTable, Scan, SqliteResponse, SqliteStatement, Window, binding_error,
    compare_rows,
};

impl Scan {
    pub(super) async fn all_rows(
        &self,
        table: &LogicalTable,
    ) -> Result<SqliteResponse, DatabaseError> {
        let rows = self.batch(table, &self.statement.sql, None).await?;
        Ok(rows.finish(None))
    }

    pub(super) async fn page(
        &self,
        table: &LogicalTable,
        window: &Window,
        boundary_sql: &str,
    ) -> Result<SqliteResponse, DatabaseError> {
        let mut offsets = vec![0; table.shards.len()];
        let mut remaining = window.offset;
        let mut limit = window.limit;
        let shard_count = i64::try_from(table.shards.len()).map_err(binding_error)?;
        while remaining > 0 && limit > 0 {
            // At most (block - 1) rows per shard can precede the earliest
            // boundary. Its rank is therefore <= remaining. Discard that
            // shard's whole block, then repeat with the smaller offset.
            let block = (remaining - 1) / shard_count + 1;
            let probes = offsets
                .iter()
                .map(|offset| offset + (block - 1))
                .collect::<Vec<_>>();
            let boundaries = self.batch(table, boundary_sql, Some((&probes, 1))).await?;
            let Some(first) = boundaries.earliest_shard() else {
                // All shards are shorter than the block. Still issue LIMIT 0
                // to resolve and validate the requested projection.
                limit = 0;
                break;
            };
            offsets[first] += block;
            remaining -= block;
        }

        let rows = self
            .batch(table, &self.statement.sql, Some((&offsets, limit)))
            .await?;
        rows.check_candidates(table).await?;
        Ok(rows.finish(Some(limit)))
    }

    async fn batch(
        &self,
        table: &LogicalTable,
        sql: &str,
        bounds: Option<(&[i64], i64)>,
    ) -> Result<Batch, DatabaseError> {
        let reads = table.shards.iter().enumerate().map(|(index, shard)| {
            let sql = match bounds {
                Some((offsets, limit)) => format!("{sql} limit {limit} offset {}", offsets[index]),
                None => sql.to_owned(),
            };
            shard.query.query(SqliteStatement {
                sql,
                bindings: self.statement.bindings.clone(),
            })
        });
        let mut result = SqliteResponse::default();
        let mut ranges = Vec::new();
        for response in try_join_all(reads).await? {
            if ranges.is_empty() {
                result.columns = response.columns;
            } else if result.columns != response.columns {
                return Err(binding_error("D1 shard result columns differ"));
            }
            let start = result.rows.len();
            result.rows.extend(response.rows);
            ranges.push(start..result.rows.len());
        }
        let key = Self::validate_keys(&result, &table.topology.key)?;
        let terms = self.order_terms(&result)?;
        Ok(Batch {
            result,
            ranges,
            key,
            terms,
        })
    }
}

// Before sorting, each shard owns one contiguous range of the response.
// Keep that provenance for boundary selection and duplicate checks.
struct Batch {
    result: SqliteResponse,
    ranges: Vec<Range<usize>>,
    key: usize,
    terms: Vec<(usize, bool)>,
}

impl Batch {
    fn earliest_shard(&self) -> Option<usize> {
        self.ranges
            .iter()
            .enumerate()
            .filter(|(_, range)| !range.is_empty())
            .min_by(|(_, a), (_, b)| {
                compare_rows(
                    &self.result.rows[a.start],
                    &self.result.rows[b.start],
                    &self.terms,
                )
            })
            .map(|(index, _)| index)
    }

    fn finish(mut self, limit: Option<i64>) -> SqliteResponse {
        if !self.terms.is_empty() {
            self.result
                .rows
                .sort_unstable_by(|a, b| compare_rows(a, b, &self.terms));
        }
        if let Some(limit) = limit {
            self.result
                .rows
                .truncate(usize::try_from(limit).unwrap_or(usize::MAX));
        }
        self.result
    }

    // A copy in another shard can fall outside its local LIMIT or predicate.
    // Probe its primary key even when that copy isn't in the merge buffer.
    async fn check_candidates(&self, table: &LogicalTable) -> Result<(), DatabaseError> {
        const D1_PARAMETER_LIMIT: usize = 100;
        for (shard, local) in table.shards.iter().zip(&self.ranges) {
            let other_keys = self.result.rows[..local.start]
                .iter()
                .chain(&self.result.rows[local.end..])
                .map(|row| &row[self.key])
                .collect::<Vec<_>>();
            for keys in other_keys.chunks(D1_PARAMETER_LIMIT) {
                let placeholders = vec!["?"; keys.len()].join(", ");
                let sql = format!(
                    "select 1 from `{}` where `{}` COLLATE BINARY in ({placeholders}) limit 1",
                    table.topology.table, table.topology.key,
                );
                let response = shard
                    .query
                    .query(SqliteStatement {
                        sql,
                        bindings: keys.iter().copied().cloned().collect(),
                    })
                    .await?;
                if !response.rows.is_empty() {
                    return Err(binding_error("The same ID exists on multiple D1 shards"));
                }
            }
        }
        Ok(())
    }
}

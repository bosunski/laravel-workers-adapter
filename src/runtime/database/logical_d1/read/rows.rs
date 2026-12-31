use std::ops::Range;

use futures_util::future::try_join_all;

use super::{
    DatabaseError, ReadContext, Scan, SqliteResponse, Window, binding_error, compare_rows,
};

impl Scan {
    pub(super) async fn all_rows(
        &self,
        context: &ReadContext<'_>,
    ) -> Result<SqliteResponse, DatabaseError> {
        let rows = self.batch(context, &self.statement.sql, None).await?;
        Ok(rows.finish(None))
    }

    pub(super) async fn page(
        &self,
        context: &ReadContext<'_>,
        window: &Window,
        boundary_sql: &str,
    ) -> Result<SqliteResponse, DatabaseError> {
        let mut offsets = vec![0; context.table.shards.len()];
        let mut remaining = window.offset;
        let mut limit = window.limit;
        let shard_count = i64::try_from(context.table.shards.len()).map_err(binding_error)?;
        while remaining > 0 && limit > 0 {
            // At most (block - 1) rows per shard can precede the earliest
            // boundary. Its rank is therefore <= remaining. Discard that
            // shard's whole block, then repeat with the smaller offset.
            let block = (remaining - 1) / shard_count + 1;
            let probes = offsets
                .iter()
                .map(|offset| offset + (block - 1))
                .collect::<Vec<_>>();
            let boundaries = self
                .batch(context, boundary_sql, Some((&probes, 1)))
                .await?;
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
            .batch(context, &self.statement.sql, Some((&offsets, limit)))
            .await?;
        Ok(rows.finish(Some(limit)))
    }

    async fn batch(
        &self,
        context: &ReadContext<'_>,
        sql: &str,
        bounds: Option<(&[i64], i64)>,
    ) -> Result<Batch, DatabaseError> {
        let reads = context
            .table
            .shards
            .iter()
            .enumerate()
            .map(|(index, shard)| {
                let sql = match bounds {
                    Some((offsets, limit)) => {
                        format!("{sql} limit {limit} offset {}", offsets[index])
                    }
                    None => sql.to_owned(),
                };
                context.query(shard, sql, &self.statement.bindings)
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
        Self::validate_keys(&result, &context.table.topology.key)?;
        let terms = self.order_terms(&result)?;
        Ok(Batch {
            result,
            ranges,
            terms,
        })
    }
}

// Before sorting, each shard owns one contiguous range of the response.
// Use these ranges to identify the shard with the earliest boundary.
struct Batch {
    result: SqliteResponse,
    ranges: Vec<Range<usize>>,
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
}

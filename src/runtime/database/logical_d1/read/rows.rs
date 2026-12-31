use futures_util::future::try_join_all;

use super::{
    DatabaseError, ReadContext, Scan, SqliteResponse, Window, binding_error, compare_rows,
};

impl Scan {
    pub(super) async fn all_rows(
        &self,
        context: &ReadContext<'_>,
    ) -> Result<SqliteResponse, DatabaseError> {
        self.merge(context, None).await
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
        let count = i64::try_from(offsets.len()).map_err(binding_error)?;
        while remaining > 0 && limit > 0 {
            let step = ProbeStep::new(remaining, count);
            let reads = offsets
                .iter()
                .enumerate()
                .map(|(index, offset)| self.probe(context, boundary_sql, index, *offset, step));
            let mut heads = try_join_all(reads).await?;
            let terms = self.order_terms(&heads[0].result)?;
            if heads
                .iter()
                .any(|head| head.result.columns != heads[0].result.columns)
            {
                return Err(binding_error("D1 shard result columns differ"));
            }

            // At most (stride - 1) rows per shard can precede the earliest
            // boundary. Until that bound reaches the remaining skip, discard
            // its entire block and reuse all the other shards' boundaries.
            while remaining > step.threshold {
                let earliest = heads
                    .iter()
                    .enumerate()
                    .filter_map(|(i, head)| Some((i, head.result.rows.last()?)))
                    .min_by(|(_, a), (_, b)| compare_rows(a, b, &terms));
                let Some((index, _)) = earliest else {
                    // Every shard has fewer rows than the stride. LIMIT 0
                    // still resolves and validates the requested projection.
                    limit = 0;
                    break;
                };
                offsets[index] += step.stride;
                remaining -= step.stride;
                let head = &mut heads[index];
                head.result.rows.pop();
                if remaining > step.threshold && head.result.rows.is_empty() && !head.exhausted {
                    let next = self
                        .probe(context, boundary_sql, index, offsets[index], step)
                        .await?;
                    if next.result.columns != head.result.columns {
                        return Err(binding_error("D1 shard result columns differ"));
                    }
                    *head = next;
                }
            }
        }
        self.merge(context, Some((&offsets, limit))).await
    }

    async fn probe(
        &self,
        context: &ReadContext<'_>,
        boundary_sql: &str,
        index: usize,
        offset: i64,
        step: ProbeStep,
    ) -> Result<Head, DatabaseError> {
        let position = offset + (step.stride - 1);
        let sql = format!("{boundary_sql} limit {} offset {position}", step.limit);
        let mut result = context
            .query(&context.table.shards[index], sql, &self.statement.bindings)
            .await?;
        Self::validate_keys(&result, &context.table.topology.key)?;
        let terms = self.order_terms(&result)?;
        // The metadata join need not preserve inner order. Pop the earliest
        // tuple from the back without shifting the rest of the buffer.
        result
            .rows
            .sort_unstable_by(|a, b| compare_rows(b, a, &terms));
        let exhausted = i64::try_from(result.rows.len()).map_err(binding_error)? < step.limit;
        Ok(Head { result, exhausted })
    }

    async fn merge(
        &self,
        context: &ReadContext<'_>,
        bounds: Option<(&[i64], i64)>,
    ) -> Result<SqliteResponse, DatabaseError> {
        let reads = context
            .table
            .shards
            .iter()
            .enumerate()
            .map(|(index, shard)| {
                let sql = match bounds {
                    Some((offsets, limit)) => format!(
                        "{} limit {limit} offset {}",
                        self.statement.sql, offsets[index]
                    ),
                    None => self.statement.sql.clone(),
                };
                context.query(shard, sql, &self.statement.bindings)
            });
        let mut result = SqliteResponse::default();
        for (index, response) in try_join_all(reads).await?.into_iter().enumerate() {
            if index == 0 {
                result.columns = response.columns;
            } else if result.columns != response.columns {
                return Err(binding_error("D1 shard result columns differ"));
            }
            result.rows.extend(response.rows);
        }
        Self::validate_keys(&result, &context.table.topology.key)?;
        let terms = self.order_terms(&result)?;
        if !terms.is_empty() {
            result
                .rows
                .sort_unstable_by(|a, b| compare_rows(a, b, &terms));
        }
        if let Some((_, limit)) = bounds {
            result
                .rows
                .truncate(usize::try_from(limit).unwrap_or(usize::MAX));
        }
        Ok(result)
    }
}

struct Head {
    result: SqliteResponse,
    exhausted: bool,
}

#[derive(Clone, Copy)]
struct ProbeStep {
    stride: i64,
    threshold: i64,
    limit: i64,
}

impl ProbeStep {
    fn new(remaining: i64, count: i64) -> Self {
        // Deep skips halve the remaining offset per round. Finish the
        // small tail with a bounded merge, even on very wide layouts.
        let chunk = count.min(16);
        if remaining <= count * chunk {
            return Self {
                stride: 1,
                threshold: 0,
                limit: remaining.min(chunk),
            };
        }
        let stride = (remaining - 1) / (2 * count) + 1;
        Self {
            stride,
            threshold: (stride - 1) * count,
            limit: 1,
        }
    }
}

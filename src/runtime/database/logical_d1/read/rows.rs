use futures_util::future::try_join_all;

use super::{
    DatabaseError, ReadContext, Scan, SqliteCell, SqliteResponse, Window, binding_error,
    compare_rows,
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
        let mut positions = vec![Position::default(); context.table.shards.len()];
        let mut remaining = window.offset;
        let mut limit = window.limit;
        let count = i64::try_from(positions.len()).map_err(binding_error)?;
        while remaining > 0 && limit > 0 {
            let step = ProbeStep::new(remaining, count);
            let reads = positions
                .iter()
                .enumerate()
                .map(|(index, position)| self.probe(context, boundary_sql, index, position, step));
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
                positions[index].offset += step.stride;
                remaining -= step.stride;
                let head = &mut heads[index];
                positions[index].boundary = head.result.rows.pop();
                if remaining > step.threshold && head.result.rows.is_empty() && !head.exhausted {
                    let next = self
                        .probe(context, boundary_sql, index, &positions[index], step)
                        .await?;
                    if next.result.columns != head.result.columns {
                        return Err(binding_error("D1 shard result columns differ"));
                    }
                    *head = next;
                }
            }
        }
        self.merge(context, Some((&positions, limit))).await
    }

    async fn probe(
        &self,
        context: &ReadContext<'_>,
        boundary_sql: &str,
        index: usize,
        position: &Position,
        step: ProbeStep,
    ) -> Result<Head, DatabaseError> {
        let mut result = self
            .window_query(
                context,
                index,
                boundary_sql,
                position,
                step.limit,
                step.stride - 1,
            )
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

    async fn window_query(
        &self,
        context: &ReadContext<'_>,
        index: usize,
        sql: &str,
        position: &Position,
        limit: i64,
        skip: i64,
    ) -> Result<SqliteResponse, DatabaseError> {
        let shard = &context.table.shards[index];
        let bindings = &self.statement.bindings;
        if let Some((seek, values)) = self.seek(sql, position, context) {
            let query = format!("{seek} limit {limit} offset {skip}");
            return context.query(shard, query, &values).await;
        }

        let offset = position.offset + skip;
        context
            .query(
                shard,
                format!("{sql} limit {limit} offset {offset}"),
                bindings,
            )
            .await
    }

    // Resume after the last block actually discarded on this shard. For a
    // two-column order, a direct range on the leading value excludes NULLs.
    // Keep absolute offsets for other predicates, types and wider orders.
    fn seek(
        &self,
        sql: &str,
        position: &Position,
        context: &ReadContext<'_>,
    ) -> Option<(String, Vec<SqliteCell>)> {
        let key = &context.table.topology.key;
        let [sort, tie] = self.order.as_slice() else {
            return None;
        };
        let [value @ SqliteCell::Integer(_), id @ SqliteCell::Text(_)] =
            position.boundary.as_deref()?
        else {
            return None;
        };
        let [filter_value] = self.statement.bindings.as_slice() else {
            return None;
        };
        if !tie.column.eq_ignore_ascii_case(key) || tie.descending {
            return None;
        }
        let (source, order) = sql.split_once(" order by ")?;
        let (_, filter) = source.split_once(" where ")?;
        let (field, comparison) = filter.split_once(' ')?;
        if !matches!(comparison, ">= ?" | "> ?" | "<= ?" | "< ?" | "= ?")
            || !field
                .rsplit('.')
                .next()?
                .eq_ignore_ascii_case(&format!("`{}`", sort.column))
        {
            return None;
        }
        let op = if sort.descending { "<" } else { ">" };
        // Disjoint ranges let a composite index seek through a large tie
        // without walking the discarded prefix for each successive probe.
        let seek = format!(
            "{source} and {field} = ? and `{key}` > ? union all {source} and {field} {op} ? order by {order}"
        );
        // Five values plus the six guard parameters fit the binding budget.
        // Leave room for the guard, LIMIT and OFFSET.
        if seek.len() + 100 > context.query_budget() {
            return None;
        }
        let bindings = vec![
            filter_value.clone(),
            value.clone(),
            id.clone(),
            filter_value.clone(),
            value.clone(),
        ];
        Some((seek, bindings))
    }

    async fn merge(
        &self,
        context: &ReadContext<'_>,
        bounds: Option<(&[Position], i64)>,
    ) -> Result<SqliteResponse, DatabaseError> {
        let reads = context
            .table
            .shards
            .iter()
            .enumerate()
            .map(|(index, shard)| async move {
                match bounds {
                    Some((positions, limit)) => {
                        self.window_query(
                            context,
                            index,
                            &self.statement.sql,
                            &positions[index],
                            limit,
                            0,
                        )
                        .await
                    }
                    None => {
                        context
                            .query(shard, self.statement.sql.clone(), &self.statement.bindings)
                            .await
                    }
                }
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

#[derive(Clone, Default)]
struct Position {
    offset: i64,
    boundary: Option<Vec<SqliteCell>>,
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

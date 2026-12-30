use std::{cmp::Ordering, collections::BTreeSet};

use super::{
    DatabaseError, SqliteCell, SqliteResponse, SqliteStatement, Topology, binding_error,
    column_name,
};

pub(super) struct Scan {
    pub(super) statement: SqliteStatement,
    order: Vec<Order>,
    count: bool,
    window: Option<Window>,
}

struct Window {
    offset: usize,
    limit: usize,
}

impl Window {
    fn parse(input: &str) -> Option<Self> {
        let (limit, offset) = match input.split_once(" offset ") {
            Some((limit, offset)) => (limit, page_size(offset)?),
            None => (input, 0),
        };
        // SQLite emits LIMIT -1 for an offset without a limit.
        let limit = if limit == "-1" {
            usize::MAX
        } else {
            page_size(limit)?
        };
        Some(Self { offset, limit })
    }

    fn apply(&self, rows: &mut Vec<Vec<SqliteCell>>) {
        rows.drain(..self.offset.min(rows.len()));
        rows.truncate(self.limit);
    }
}

// SQLite accepts signed 64-bit bounds. A larger-than-Wasm offset is past
// the end of any in-memory result and must never wrap around to page one.
fn page_size(input: &str) -> Option<usize> {
    if !input.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let size = input.parse::<i64>().ok()?;
    Some(usize::try_from(size).unwrap_or(usize::MAX))
}

struct Order {
    column: String,
    descending: bool,
}

impl Scan {
    pub(super) fn finish(
        &self,
        result: &mut SqliteResponse,
        key: usize,
        schema: &str,
    ) -> Result<(), DatabaseError> {
        if !self.order.is_empty() || self.window.is_some() {
            self.sort(result, key, schema)?;
        }
        if let Some(window) = &self.window {
            window.apply(&mut result.rows);
        }
        if self.count {
            // Count validated keys, so a duplicate on another shard cannot
            // silently inflate the scalar returned to the builder.
            let count = i64::try_from(result.rows.len()).map_err(binding_error)?;
            result.columns = vec!["aggregate".into()];
            result.rows = vec![vec![SqliteCell::Integer(count)]];
        }
        Ok(())
    }

    fn sort(
        &self,
        result: &mut SqliteResponse,
        key: usize,
        schema: &str,
    ) -> Result<(), DatabaseError> {
        // D1 returns values but no column collation. Never silently apply
        // binary order to a table that declares its own collating sequence.
        if schema
            .split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_')
            .any(|word| word.eq_ignore_ascii_case("collate"))
        {
            return Err(binding_error(
                "Sharded D1 ordering requires default SQLite collations",
            ));
        }
        let mut terms = Vec::new();
        for order in &self.order {
            let index = result
                .columns
                .iter()
                .position(|name| name.eq_ignore_ascii_case(&order.column))
                .ok_or_else(|| binding_error("Sharded D1 ordering requires selected columns"))?;
            terms.push((index, order.descending));
        }
        if !terms.iter().any(|(index, _)| *index == key) {
            terms.push((key, false));
        }

        for row in &result.rows {
            for &(index, _) in &terms {
                match row.get(index) {
                    None => return Err(binding_error("Missing D1 order value")),
                    Some(SqliteCell::Real(n))
                        if !n.is_finite() || n.abs() >= 9_007_199_254_740_992.0 =>
                    {
                        return Err(binding_error(
                            "D1 order value exceeds safe numeric precision",
                        ));
                    }
                    _ => {}
                }
            }
        }
        result.rows.sort_unstable_by(|left, right| {
            for &(index, descending) in &terms {
                let order = compare(&left[index], &right[index]);
                if !order.is_eq() {
                    return if descending { order.reverse() } else { order };
                }
            }
            Ordering::Equal
        });
        Ok(())
    }
}

// SQLite compares storage classes in NULL, numeric, text, blob order.
// The Worker binding only decodes safe JS integers as Integer.
fn compare(left: &SqliteCell, right: &SqliteCell) -> Ordering {
    use SqliteCell::{Blob, Integer, Null, Real, Text};

    match (left, right) {
        (Null, Null) => Ordering::Equal,
        (Null, _) => Ordering::Less,
        (_, Null) => Ordering::Greater,
        (Blob(a), Blob(b)) => a.cmp(b),
        (Blob(_), _) => Ordering::Greater,
        (_, Blob(_)) => Ordering::Less,
        (Text(a), Text(b)) => a.cmp(b),
        (Text(_), _) => Ordering::Greater,
        (_, Text(_)) => Ordering::Less,
        (Integer(a), Integer(b)) => a.cmp(b),
        (Real(a), Real(b)) => a.total_cmp(b),
        (Integer(a), Real(b)) => (*a as f64).total_cmp(b),
        (Real(a), Integer(b)) => a.total_cmp(&(*b as f64)),
    }
}

fn order_by(input: &str, prefix: &str) -> Option<Vec<Order>> {
    input
        .split(", ")
        .map(|term| {
            let (field, direction) = term.split_once(' ')?;
            let column = column_name(field.strip_prefix(prefix).unwrap_or(field))?;
            let descending = match direction {
                "asc" => false,
                "desc" => true,
                _ => return None,
            };
            Some(Order {
                column: column.to_owned(),
                descending,
            })
        })
        .collect()
}

// Recognize the builder's model or table projection and bound predicates.
// D1 evaluates the expression, including SQLite's precedence and NULL handling.
pub(super) fn model_scan(topology: &Topology, statement: SqliteStatement) -> Option<Scan> {
    let source = format!(" from `{}`", topology.table);
    // Laravel wraps a limited count in a derived table. Unwrap only
    // this exact builder shape and apply its window once, after merging.
    let limited_count = statement
        .sql
        .strip_prefix("select count(*) as `aggregate` from (select null as `aggregate_value`");
    let (fields, tail) = match limited_count {
        Some(inner) => (
            "*",
            inner
                .strip_prefix(&source)?
                .strip_suffix(") as `aggregate_table`")?,
        ),
        None => statement.sql.strip_prefix("select ")?.split_once(&source)?,
    };
    let (tail, window) = match tail.split_once(" limit ") {
        Some((tail, bounds)) => (tail, Some(Window::parse(bounds)?)),
        None => (tail, None),
    };
    let prefix = format!("`{}`.", topology.table);
    let scalar = fields == "count(*) as `aggregate`";
    if limited_count.is_some() && window.is_none() || scalar && window.is_some() {
        return None;
    }
    if !scalar && fields != "*" && fields != format!("{prefix}*") {
        let mut columns = BTreeSet::new();
        let mut has_key = false;
        for field in fields.split(", ") {
            let name = column_name(field.strip_prefix(&prefix).unwrap_or(field))?;
            if !columns.insert(name.to_ascii_lowercase()) {
                return None;
            }
            has_key |= name == topology.key;
        }
        if !has_key {
            return None;
        }
    }

    let (tail, order) = match tail.split_once(" order by ") {
        Some((tail, terms)) if !scalar => (tail, order_by(terms, &prefix)?),
        Some(_) => return None,
        None => (tail, Vec::new()),
    };
    let mut sql = if scalar {
        format!("select {prefix}`{}`{source}", topology.key)
    } else {
        format!("select {fields}{source}")
    };
    if !tail.is_empty() {
        let predicate = tail.strip_prefix(" where ")?;
        sql.push_str(" where ");
        sql.push_str(&filter(
            predicate,
            &prefix,
            &topology.key,
            &statement.bindings,
        )?);
    } else if !statement.bindings.is_empty() {
        return None;
    }
    Some(Scan {
        statement: SqliteStatement {
            sql,
            bindings: statement.bindings,
        },
        order,
        count: scalar || limited_count.is_some(),
        window,
    })
}

fn filter(mut input: &str, prefix: &str, key: &str, mut bindings: &[SqliteCell]) -> Option<String> {
    let mut sql = String::new();
    let mut depth = 0usize;
    loop {
        while input.starts_with('(') || input.starts_with("not (") {
            let (open, rest) = input.split_once('(')?;
            sql.push_str(open);
            sql.push('(');
            depth += 1;
            input = rest;
        }

        if let Some(rest) = input
            .strip_prefix("0 = 1")
            .or_else(|| input.strip_prefix("1 = 1"))
        {
            // The builder compiles empty IN and NOT IN lists to constants.
            sql.push_str(&input[..5]);
            input = rest;
        } else {
            let (field, predicate) = input.split_once(' ')?;
            let name = column_name(field.strip_prefix(prefix).unwrap_or(field))?;
            let rest = after_comparison(predicate)?;
            let comparison = &predicate[..predicate.len() - rest.len()];
            let count = comparison.matches('?').count();
            let (values, remaining) = bindings.split_at_checked(count)?;
            bindings = remaining;

            sql.push_str(field);
            if name.eq_ignore_ascii_case(key) {
                if values
                    .iter()
                    .any(|value| !matches!(value, SqliteCell::Text(_)))
                {
                    return None;
                }
                sql.push_str(" COLLATE BINARY");
            }
            sql.push(' ');
            sql.push_str(comparison);
            input = rest;
        }

        while let Some(rest) = input.strip_prefix(')') {
            depth = depth.checked_sub(1)?;
            sql.push(')');
            input = rest;
        }
        if input.is_empty() {
            return (depth == 0 && bindings.is_empty()).then_some(sql);
        }
        let connector = [" and ", " or "]
            .into_iter()
            .find(|word| input.starts_with(word))?;
        sql.push_str(connector);
        input = &input[connector.len()..];
    }
}

fn after_comparison(input: &str) -> Option<&str> {
    for pattern in [
        "= ?",
        "<> ?",
        "< ?",
        "<= ?",
        "> ?",
        ">= ?",
        "is null",
        "is not null",
        "is ?",
        "is not ?",
    ] {
        if let Some(rest) = input.strip_prefix(pattern) {
            return Some(rest);
        }
    }

    let input = input.strip_prefix("not ").unwrap_or(input);
    if let Some(rest) = input.strip_prefix("like ?") {
        return Some(rest.strip_prefix(" escape '\\'").unwrap_or(rest));
    }
    if let Some(rest) = input.strip_prefix("in (?") {
        let mut tail = rest;
        while let Some(next) = tail.strip_prefix(", ?") {
            tail = next;
        }
        return tail.strip_prefix(')');
    }
    input
        .strip_prefix("between ? and ?")
        .or_else(|| input.strip_prefix("glob ?"))
}

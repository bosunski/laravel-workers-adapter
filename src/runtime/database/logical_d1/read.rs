mod guard;
mod rows;

use guard::ReadContext;

use std::{cmp::Ordering, collections::BTreeSet};

use super::{
    DatabaseError, LogicalTable, SqliteCell, SqliteResponse, SqliteStatement, Topology,
    binding_error, column_name,
};

pub(super) struct Scan {
    statement: SqliteStatement,
    order: Vec<Order>,
    operation: Read,
}

enum Read {
    All,
    Count(Option<Window>),
    Page {
        window: Window,
        boundary_sql: String,
    },
}

struct Window {
    offset: i64,
    limit: i64,
}

impl Window {
    fn parse(input: &str) -> Option<Self> {
        let (limit, offset) = match input.split_once(" offset ") {
            Some((limit, offset)) => (limit, page_size(offset)?),
            None => (input, 0),
        };
        // SQLite emits LIMIT -1 for an offset without a limit.
        let limit = if limit == "-1" {
            i64::MAX
        } else {
            page_size(limit)?
        };
        Some(Self { offset, limit })
    }
}

// SQLite accepts signed 64-bit bounds, including on 32-bit Wasm.
fn page_size(input: &str) -> Option<i64> {
    if !input.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    input.parse().ok()
}

struct Order {
    column: String,
    descending: bool,
}

impl Scan {
    fn validate_schema(&self, schema: &str) -> Result<(), DatabaseError> {
        if self.order.is_empty() && matches!(self.operation, Read::All | Read::Count(None)) {
            return Ok(());
        }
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
        Ok(())
    }

    pub(super) async fn read(&self, table: &LogicalTable) -> Result<SqliteResponse, DatabaseError> {
        let context = ReadContext::prepare(table, self).await?;
        match &self.operation {
            Read::All => self.all_rows(&context).await,
            Read::Page {
                window,
                boundary_sql,
            } => self.page(&context, window, boundary_sql).await,
            Read::Count(window) => self.count_rows(&context, window.as_ref()).await,
        }
    }

    fn validate_keys(result: &SqliteResponse, model_key: &str) -> Result<(), DatabaseError> {
        let key = result
            .columns
            .iter()
            .position(|name| name == model_key)
            .ok_or_else(|| binding_error("D1 shard result is missing the model key"))?;
        let mut ids = BTreeSet::new();
        for row in &result.rows {
            let Some(SqliteCell::Text(id)) = row.get(key) else {
                return Err(binding_error("D1 shard returned a non-text model key"));
            };
            if !ids.insert(id) {
                return Err(binding_error("The same ID exists on multiple D1 shards"));
            }
        }

        Ok(())
    }

    async fn count_rows(
        &self,
        context: &ReadContext<'_>,
        window: Option<&Window>,
    ) -> Result<SqliteResponse, DatabaseError> {
        let mut total = 0i64;
        for shard in &context.table.shards {
            let response = context
                .query(shard, self.statement.sql.clone(), &self.statement.bindings)
                .await?;
            let [row] = response.rows.as_slice() else {
                return Err(binding_error("Expected a single count from each D1 shard"));
            };
            let [SqliteCell::Integer(count), SqliteCell::Integer(0)] = row.as_slice() else {
                return Err(binding_error("Invalid D1 count or model data"));
            };
            total = total
                .checked_add(*count)
                .filter(|_| *count >= 0)
                .ok_or_else(|| binding_error("D1 count out of range"))?;
        }
        if let Some(window) = window {
            total = (total - window.offset).clamp(0, window.limit);
        }
        Ok(SqliteResponse {
            columns: vec!["aggregate".into()],
            rows: vec![vec![SqliteCell::Integer(total)]],
            ..SqliteResponse::default()
        })
    }

    fn order_terms(&self, result: &SqliteResponse) -> Result<Vec<(usize, bool)>, DatabaseError> {
        let mut terms = Vec::new();
        for order in &self.order {
            let index = result
                .columns
                .iter()
                .position(|name| name.eq_ignore_ascii_case(&order.column))
                .ok_or_else(|| binding_error("Sharded D1 ordering requires selected columns"))?;
            terms.push((index, order.descending));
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
        Ok(terms)
    }
}

fn compare_rows(left: &[SqliteCell], right: &[SqliteCell], terms: &[(usize, bool)]) -> Ordering {
    for &(index, descending) in terms {
        let order = compare(&left[index], &right[index]);
        if !order.is_eq() {
            return if descending { order.reverse() } else { order };
        }
    }
    Ordering::Equal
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
pub(super) fn model_scan(topology: &Topology, mut statement: SqliteStatement) -> Option<Scan> {
    let mut source = format!(" from `{}`", topology.table);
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

    let (tail, mut order) = match tail.split_once(" order by ") {
        Some((tail, terms)) if !scalar => (tail, order_by(terms, &prefix)?),
        Some(_) => return None,
        None => (tail, Vec::new()),
    };
    if !tail.is_empty() {
        let predicate = tail.strip_prefix(" where ")?;
        source.push_str(" where ");
        source.push_str(&filter(
            predicate,
            &prefix,
            &topology.key,
            &statement.bindings,
        )?);
    } else if !statement.bindings.is_empty() {
        return None;
    }
    let (sql, operation) = if scalar || limited_count.is_some() {
        let sql = if order.is_empty()
            && let Some(totals) = &topology.totals
            && let Some(sql) = totals.count(&prefix, tail, &statement.bindings)
        {
            statement.bindings.clear();
            sql
        } else {
            count_sql(&prefix, &topology.key, &source, &order)
        };
        (sql, Read::Count(window))
    } else if let Some(window) = window {
        append_key_order(&mut order, &topology.key);
        page_sql(&prefix, fields, &source, &order, window)
    } else {
        if !order.is_empty() {
            append_key_order(&mut order, &topology.key);
        }
        (format!("select {fields}{source}"), Read::All)
    };
    Some(Scan {
        statement: SqliteStatement {
            sql,
            bindings: statement.bindings,
        },
        order,
        operation,
    })
}

fn append_key_order(order: &mut Vec<Order>, key: &str) {
    if !order
        .iter()
        .any(|term| term.column.eq_ignore_ascii_case(key))
    {
        order.push(Order {
            column: key.to_owned(),
            descending: false,
        });
    }
}

fn count_sql(prefix: &str, key: &str, source: &str, order: &[Order]) -> String {
    // Ordering does not affect cardinality. Still resolve every sort column
    // and reject unsafe numbers, as the equivalent ordered read would.
    let mut invalid = format!("typeof({prefix}`{key}`) <> 'text'");
    for term in order {
        let field = format!("{prefix}`{}`", term.column);
        invalid.push_str(&format!(
            " or (typeof({field}) in ('integer', 'real') and \
             ({field} <= -9007199254740992 or {field} >= 9007199254740992))"
        ));
    }
    format!(
        "select count(*) as `aggregate`, count(case when {invalid} then 1 end) as `invalid`{source}"
    )
}

fn page_sql(
    prefix: &str,
    fields: &str,
    source: &str,
    order: &[Order],
    window: Window,
) -> (String, Read) {
    // Use the same qualified columns and directions for boundary probes,
    // shard limits and the final merge, including the key tie-breaker.
    let mut columns = Vec::new();
    let mut terms = Vec::new();
    for term in order {
        let field = format!("{prefix}`{}`", term.column);
        let direction = if term.descending { "desc" } else { "asc" };
        terms.push(format!("{field} {direction}"));
        columns.push(field);
    }
    let ordered = format!("{source} order by {}", terms.join(", "));
    let boundary_sql = format!("select {}{ordered}", columns.join(", "));
    (
        format!("select {fields}{ordered}"),
        Read::Page {
            window,
            boundary_sql,
        },
    )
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

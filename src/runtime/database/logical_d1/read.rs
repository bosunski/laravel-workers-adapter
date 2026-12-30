use std::collections::BTreeSet;

use super::{SqliteCell, SqliteStatement, Topology, column_name};

// Recognize the builder's model or table projection and bound predicates.
// D1 evaluates the expression, including SQLite's precedence and NULL handling.
pub(super) fn model_scan(
    topology: &Topology,
    statement: SqliteStatement,
) -> Option<SqliteStatement> {
    let source = format!(" from `{}`", topology.table);
    let (fields, tail) = statement.sql.strip_prefix("select ")?.split_once(&source)?;
    let prefix = format!("`{}`.", topology.table);
    if fields != "*" && fields != format!("{prefix}*") {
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

    let mut sql = format!("select {fields}{source}");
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
    Some(SqliteStatement {
        sql,
        bindings: statement.bindings,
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

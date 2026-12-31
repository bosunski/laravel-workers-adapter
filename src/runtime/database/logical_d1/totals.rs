// One local, transactionally maintained threshold. Only the exact builder
// predicate can use it. Store matching invalid keys as well as row counts.
use serde::Deserialize;
use worker::{D1Database, Error};

use super::{Routing, SqliteCell, Topology, identifier};

#[derive(Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Totals {
    column: String,
    minimum: i32,
    #[serde(default)]
    pub(super) install: bool,
}

const TABLE: &str = "CREATE TABLE _laravel_d1_totals (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    total INTEGER NOT NULL CHECK(total >= 0),
    invalid INTEGER NOT NULL CHECK(invalid BETWEEN 0 AND total),
    matched INTEGER NOT NULL CHECK(matched BETWEEN 0 AND total),
    bad INTEGER NOT NULL CHECK(bad BETWEEN 0 AND min(invalid, matched))
) STRICT";

impl Totals {
    pub(super) fn valid(&self, topology: &Topology) -> bool {
        topology.routing == Routing::BucketsV1
            && identifier(&self.column)
            && !self.column.eq_ignore_ascii_case(&topology.key)
            && [&self.column, &topology.table, &topology.key]
                .iter()
                .all(|name| name.len() <= 64)
    }

    fn definitions(&self, topology: &Topology) -> [String; 4] {
        let table = &topology.table;
        let trigger = |event: &str, changes: &[(&str, &str)]| {
            let mut total = "total".to_owned();
            let mut invalid = "invalid".to_owned();
            let mut matched = "matched".to_owned();
            let mut bad = "bad".to_owned();
            for (row, sign) in changes {
                let non_text = format!("(typeof({row}.`{}`) <> 'text')", topology.key);
                let included = format!("coalesce({row}.`{}` >= {}, 0)", self.column, self.minimum);
                total.push_str(&format!(" {sign} 1"));
                invalid.push_str(&format!(" {sign} {non_text}"));
                matched.push_str(&format!(" {sign} {included}"));
                bad.push_str(&format!(" {sign} ({non_text} AND {included})"));
            }
            format!(
                "CREATE TRIGGER _laravel_d1_{event} AFTER {event} ON `{table}` BEGIN
                 UPDATE _laravel_d1_totals SET total = {total}, invalid = {invalid},
                 matched = {matched}, bad = {bad} WHERE singleton = 1;
                 SELECT RAISE(ABORT, 'Missing totals') WHERE changes() <> 1; END"
            )
        };
        let add = ("NEW", "+");
        let remove = ("OLD", "-");
        [
            TABLE.into(),
            trigger("insert", &[add]),
            trigger("delete", &[remove]),
            trigger("update", &[remove, add]),
        ]
    }

    pub(super) async fn provision(
        &self,
        db: &D1Database,
        topology: &Topology,
    ) -> worker::Result<()> {
        let exists = db
            .prepare("SELECT 1 AS present FROM sqlite_schema WHERE name = '_laravel_d1_totals'")
            .first::<u32>(Some("present"))
            .await?;
        if exists.is_some() {
            return Ok(());
        }
        let plain = format!(
            "{} AND EXISTS (SELECT 1 FROM pragma_table_info(?1)
            WHERE name = ?3 AND upper(type) = 'INTEGER')",
            super::schema_sql(topology, None)
        );
        if db
            .prepare(plain)
            .bind(&[
                topology.table.as_str().into(),
                topology.key.as_str().into(),
                self.column.as_str().into(),
            ])?
            .first::<String>(Some("definition"))
            .await?
            .is_none()
        {
            return Err(Error::RustError(
                "Expected an unmodified table before installing totals".into(),
            ));
        }
        let mut batch = self
            .definitions(topology)
            .into_iter()
            .map(|sql| db.prepare(sql))
            .collect::<Vec<_>>();
        let matched = format!("`{}` >= {}", self.column, self.minimum);
        let invalid = format!("typeof(`{}`) <> 'text'", topology.key);
        batch.push(db.prepare(format!(
            "INSERT INTO _laravel_d1_totals SELECT 1, count(*),
                count(*) FILTER (WHERE {invalid}), count(*) FILTER (WHERE {matched}),
                count(*) FILTER (WHERE {invalid} AND {matched}) FROM `{}`",
            topology.table
        )));
        db.batch(batch).await?;
        Ok(())
    }

    pub(super) fn schema(&self, topology: &Topology) -> String {
        let definitions = self
            .definitions(topology)
            .map(|sql| format!("'{}'", sql.replace('\'', "''")))
            .join(", ");
        format!(
            "SELECT max(CASE WHEN type = 'table' AND tbl_name = ?1 COLLATE NOCASE THEN sql END) AS sql
             FROM sqlite_schema WHERE tbl_name COLLATE NOCASE IN (?1, '_laravel_d1_totals')
             AND type IN ('table', 'trigger')
             HAVING count(*) = 5 AND sum(sql IN ({definitions})) = 4
             AND EXISTS (SELECT 1 FROM _laravel_d1_totals WHERE singleton = 1)
             AND EXISTS (SELECT 1 FROM pragma_table_info(?1) WHERE name = '{}' AND upper(type) = 'INTEGER')",
            self.column
        )
    }

    pub(super) fn count(&self, prefix: &str, tail: &str, values: &[SqliteCell]) -> Option<String> {
        let columns = match (tail, values) {
            ("", []) => "total, invalid",
            (predicate, [SqliteCell::Integer(value)]) if *value == i64::from(self.minimum) => {
                let field = format!("`{}` >= ?", self.column);
                if predicate != format!(" where {prefix}{field}")
                    && predicate != format!(" where {field}")
                {
                    return None;
                }
                "matched, bad"
            }
            _ => return None,
        };
        Some(format!(
            "select {columns} from _laravel_d1_totals where singleton = 1"
        ))
    }
}

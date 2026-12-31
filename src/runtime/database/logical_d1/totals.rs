// One local, transactionally maintained threshold. Only the exact builder
// predicate can use it. Store matching invalid keys as well as row counts.
use serde::Deserialize;
use worker::{D1Database, Error};

use super::{SqliteCell, Topology, identifier};

#[derive(Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Totals {
    column: String,
    minimum: i32,
    #[serde(default)]
    pub(super) install: bool,
}

impl Totals {
    pub(super) fn valid(&self, topology: &Topology) -> bool {
        identifier(&self.column)
            && !self.column.eq_ignore_ascii_case(&topology.key)
            && [&self.column, &topology.table, &topology.key]
                .iter()
                .all(|name| name.len() <= 64)
    }

    fn definitions(&self, topology: &Topology) -> [String; 4] {
        crate::bucket_totals::definitions(
            &topology.table,
            &topology.key,
            &self.column,
            self.minimum,
        )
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

use serde::Deserialize;

use super::super::{SCHEMA_SQL, Shard, SqliteBinding};
use super::{
    DatabaseError, LogicalTable, Read, Scan, SqliteCell, SqliteResponse, SqliteStatement,
    binding_error,
};

// Per logical query, including all of its offset probes. Nothing survives
// into the next Laravel call, even on a warm Worker.
pub(super) struct ReadContext<'a> {
    pub(super) table: &'a LogicalTable,
    schema: Option<String>,
}

impl<'a> ReadContext<'a> {
    pub(super) async fn prepare(
        table: &'a LogicalTable,
        scan: &Scan,
    ) -> Result<Self, DatabaseError> {
        if matches!(scan.operation, Read::All) {
            scan.validate_schema(&table.validate_shards().await?)?;
            return Ok(Self {
                table,
                schema: None,
            });
        }

        table.validate_owners().await?;
        #[derive(Deserialize)]
        struct Anchor {
            definition: String,
            width: usize,
        }
        let anchor = table.shards[0]
            .query
            .database()
            .prepare(format!(
                "SELECT definition, (SELECT count(*) FROM pragma_table_xinfo(?1)) AS width
                 FROM ({SCHEMA_SQL})"
            ))
            .bind(&[
                table.topology.table.as_str().into(),
                table.topology.key.as_str().into(),
            ])
            .map_err(binding_error)?
            .first::<Anchor>(None)
            .await
            .map_err(binding_error)?
            .ok_or_else(|| binding_error("Invalid D1 reference schema"))?;
        scan.validate_schema(&anchor.definition)?;

        // Leave room for two extra columns and two parameters. Fall back
        // to independent validation near D1's limits, including SELECT *.
        // Reserve 2 KB of the 100 KB statement limit for the guard and bounds.
        let oversized_probe = matches!(&scan.operation, Read::Page { boundary_sql, .. } if boundary_sql.len() > 98_000);
        if anchor.width > 98
            || scan.order.len() > 98
            || scan.statement.bindings.len() > 98
            || scan.statement.sql.len() > 98_000
            || oversized_probe
        {
            table.validate_definitions(&anchor.definition).await?;
            return Ok(Self {
                table,
                schema: None,
            });
        }
        Ok(Self {
            table,
            schema: Some(anchor.definition),
        })
    }

    pub(super) async fn query(
        &self,
        shard: &Shard,
        sql: String,
        values: &[SqliteCell],
    ) -> Result<SqliteResponse, DatabaseError> {
        let Some(expected) = &self.schema else {
            return shard
                .query
                .query(SqliteStatement {
                    sql,
                    bindings: values.to_vec(),
                })
                .await;
        };

        // Keep D1's positional headers and blob values. The window runs over
        // the limited result, transmitting the definition only once. The last
        // column distinguishes an empty LEFT JOIN from a row with a NULL key.
        let sql = format!(
            "SELECT CASE WHEN row_number() OVER () = 1 THEN guard.definition END, payload.*
             FROM ({SCHEMA_SQL}) AS guard
             LEFT JOIN (SELECT data.*, 1 AS present FROM ({sql}) AS data) AS payload ON 1"
        );
        let mut bindings = vec![
            SqliteCell::Text(self.table.topology.table.clone()),
            SqliteCell::Text(self.table.topology.key.clone()),
        ];
        bindings.extend_from_slice(values);
        let mut result = shard.query.query(SqliteStatement { sql, bindings }).await?;
        let Some(SqliteCell::Text(schema)) = result.rows.first().and_then(|row| row.first()) else {
            return Err(binding_error("Missing or invalid D1 shard schema"));
        };
        if schema != expected {
            return Err(binding_error("D1 shard table definitions differ"));
        }
        let width = result.columns.len();
        if width < 3 || result.rows.iter().any(|row| row.len() != width) {
            return Err(binding_error("Invalid guarded D1 result"));
        }
        result.columns.pop();
        result.columns.remove(0);
        if result.rows.len() == 1 && matches!(result.rows[0].last(), Some(SqliteCell::Null)) {
            result.rows.clear();
        }
        for row in &mut result.rows {
            if !matches!(row.pop(), Some(SqliteCell::Integer(1))) {
                return Err(binding_error("Invalid guarded D1 row"));
            }
            row.remove(0);
        }
        Ok(result)
    }
}

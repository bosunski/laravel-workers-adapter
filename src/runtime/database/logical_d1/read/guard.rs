use serde::Deserialize;

use super::super::{Layout, SCHEMA_SQL, Shard, SqliteBinding};
use super::{
    DatabaseError, LogicalTable, Read, Scan, SqliteCell, SqliteResponse, SqliteStatement,
    binding_error,
};

// Only a row from the expected physical database may admit a payload.
// The first two bindings belong to SCHEMA_SQL.
const VERIFIED_SHARD: &str = "SELECT owner FROM _laravel_d1_identity
    JOIN _laravel_d1_owner USING (singleton)
    WHERE singleton = 1 AND binding COLLATE BINARY = ?3
      AND identity COLLATE BINARY = ?4 AND partition_key IS NULL";

#[derive(Deserialize)]
struct Anchor {
    definition: String,
    width: usize,
    owner: String,
    layout: String,
    shard_count: usize,
}

// Per logical query, including all of its offset probes. Nothing survives
// into the next Laravel call, even on a warm Worker.
pub(super) struct ReadContext<'a> {
    pub(super) table: &'a LogicalTable,
    anchor: Option<Anchor>,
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
                anchor: None,
            });
        }

        let first = &table.shards[0];
        let anchor = first
            .query
            .database()
            .prepare(format!(
                "SELECT definition, (SELECT count(*) FROM pragma_table_xinfo(?1)) AS width,
                        owner, layout, shard_count
                 FROM ({SCHEMA_SQL}) CROSS JOIN ({VERIFIED_SHARD})
                 CROSS JOIN _laravel_d1_layout WHERE singleton = 1"
            ))
            .bind(&[
                table.topology.table.as_str().into(),
                table.topology.key.as_str().into(),
                first.identity.binding.as_str().into(),
                first.identity.identity.as_str().into(),
            ])
            .map_err(binding_error)?
            .first::<Anchor>(None)
            .await
            .map_err(binding_error)?
            .ok_or_else(|| binding_error("Invalid D1 reference shard"))?;
        let recorded =
            Layout::from_record(&anchor.layout, anchor.shard_count).map_err(binding_error)?;
        table.verify_publication(Some(recorded)).await?;
        table
            .directory
            .verify_owner(&anchor.owner)
            .await
            .map_err(binding_error)?;
        scan.validate_schema(&anchor.definition)?;

        // Leave room for one extra column and six parameters. Fall back
        // to independent validation near D1's limits, including SELECT *.
        // Reserve 2 KB of the 100 KB statement limit for the guard and bounds.
        let oversized_probe = matches!(&scan.operation, Read::Page { boundary_sql, .. } if boundary_sql.len() > 98_000);
        if anchor.width > 99
            || scan.order.len() > 99
            || scan.statement.bindings.len() > 94
            || scan.statement.sql.len() > 98_000
            || oversized_probe
        {
            table.validate_owners().await?;
            table.validate_definitions(&anchor.definition).await?;
            return Ok(Self {
                table,
                anchor: None,
            });
        }
        Ok(Self {
            table,
            anchor: Some(anchor),
        })
    }

    pub(super) async fn query(
        &self,
        shard: &Shard,
        sql: String,
        values: &[SqliteCell],
    ) -> Result<SqliteResponse, DatabaseError> {
        let Some(anchor) = &self.anchor else {
            return shard
                .query
                .query(SqliteStatement {
                    sql,
                    bindings: values.to_vec(),
                })
                .await;
        };

        // Match the exact definition before the LEFT JOIN. A missing guard
        // returns no row; an empty payload still returns one NULL sentinel.
        let generation = self.table.generation_predicate();
        let sql = format!(
            "SELECT payload.* FROM ({VERIFIED_SHARD} AND owner COLLATE BINARY = ?5{generation})
             CROSS JOIN (SELECT 1 FROM ({SCHEMA_SQL}) WHERE definition = ?6) AS guard
             LEFT JOIN (SELECT data.*, 1 AS present FROM ({sql}) AS data) AS payload ON 1"
        );
        let mut bindings = vec![
            SqliteCell::Text(self.table.topology.table.clone()),
            SqliteCell::Text(self.table.topology.key.clone()),
            SqliteCell::Text(shard.identity.binding.clone()),
            SqliteCell::Text(shard.identity.identity.clone()),
            SqliteCell::Text(anchor.owner.clone()),
            SqliteCell::Text(anchor.definition.clone()),
        ];
        bindings.extend_from_slice(values);
        let mut result = shard.query.query(SqliteStatement { sql, bindings }).await?;
        if result.rows.is_empty() {
            return Err(binding_error("Invalid D1 shard identity, owner or schema"));
        }
        let width = result.columns.len();
        if width < 2 || result.rows.iter().any(|row| row.len() != width) {
            return Err(binding_error("Invalid guarded D1 result"));
        }
        result.columns.pop();
        if result.rows.len() == 1 && matches!(result.rows[0].last(), Some(SqliteCell::Null)) {
            result.rows.clear();
        }
        for row in &mut result.rows {
            if !matches!(row.pop(), Some(SqliteCell::Integer(1))) {
                return Err(binding_error("Invalid guarded D1 row"));
            }
        }
        Ok(result)
    }
}

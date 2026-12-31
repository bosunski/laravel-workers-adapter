use std::collections::BTreeSet;

use super::{
    DatabaseError, LogicalTable, Routing, Shard, SqliteBinding, SqliteCell, SqliteResponse,
    SqliteStatement, binding_error, column_name, stable_hash, validated_schema,
};

impl LogicalTable {
    pub(super) async fn insert_target(&self, key: &str) -> Result<&Shard, DatabaseError> {
        self.verify_layout().await?;
        let first = &self.shards[0];
        let owner = self.verified_owner(first).await?;
        self.directory
            .verify_owner(&owner)
            .await
            .map_err(binding_error)?;

        let verification = self
            .directory
            .verification(first.query.database())
            .await
            .map_err(binding_error)?;
        if let Some(state) = &verification {
            if state.owner != owner {
                return Err(binding_error("D1 verification owner changed"));
            }
            if key.len() > 128 * 1024 {
                return Err(binding_error("Verified D1 keys cannot exceed 128 KiB"));
            }
        } else {
            // Without a completed audit, an ID can live anywhere, including
            // outside its hash history. Only verified layouts can skip this.
            for shard in &self.shards {
                let (claim, present) = self.probe_key(shard, key).await?;
                if claim != owner {
                    return Err(binding_error("D1 shards have different owners"));
                }
                if present {
                    return Err(binding_error("D1 key already exists"));
                }
            }

            self.verify_layout().await?;
        }

        // A retained placement wins over the current hash. Concurrent inserts
        // converge on this reservation and the local primary key decides the winner.
        let target = &self.shards[stable_hash(key) % self.shards.len()];
        let binding = match &verification {
            Some(state) => {
                self.directory
                    .claim(first.query.database(), state, key, &target.identity.binding)
                    .await
            }
            None => self.directory.reserve(key, &target.identity.binding).await,
        }
        .map_err(binding_error)?;
        let shard = self.binding(&binding)?;
        if self.verified_owner(shard).await? != owner {
            return Err(binding_error("D1 shard owner changed"));
        }
        let schema = validated_schema(shard.query.database(), &self.topology)
            .await
            .map_err(binding_error)?;
        if verification.is_some_and(|state| state.definition != schema) {
            return Err(binding_error("D1 verified schema changed"));
        }
        Ok(shard)
    }

    // A write must target one explicit text ID. Do not expand an arbitrary
    // filter into multiple independently committed statements.
    pub(super) async fn write(
        &self,
        mut statement: SqliteStatement,
    ) -> Result<SqliteResponse, DatabaseError> {
        let (key, values) = statement
            .bindings
            .split_last()
            .ok_or_else(|| binding_error("Sharded D1 writes require a primary key"))?;
        let SqliteCell::Text(key) = key else {
            return Err(binding_error(
                "Sharded D1 writes require a text primary key",
            ));
        };
        let (change, predicate) = statement
            .sql
            .split_once(" where ")
            .ok_or_else(|| binding_error("Sharded D1 writes require a primary-key predicate"))?;
        let table = &self.topology.table;
        let column = &self.topology.key;
        let field = predicate
            .strip_prefix(&format!("`{table}`."))
            .unwrap_or(predicate);
        if field != format!("`{column}` = ?") {
            return Err(binding_error(
                "Sharded D1 writes require one exact primary-key predicate",
            ));
        }

        let deleting = change == format!("delete from `{table}`") && values.is_empty();
        let action = if deleting {
            // Keep the placement. Reinserting an ID after expansion must
            // still agree with requests using the earlier layout.
            change.to_owned()
        } else {
            let assignments = change
                .strip_prefix(&format!("update `{table}` set "))
                .ok_or_else(|| binding_error("Unsupported sharded D1 write"))?;
            validate_assignments(assignments, values.len(), column)?;
            // Override a schema-level REPLACE policy so a unique conflict
            // cannot delete another row as a side effect of this update.
            format!("update or abort `{table}` set {assignments}")
        };
        statement.sql = format!("{action} where `{column}` COLLATE BINARY = ?");

        if self.topology.routing == Routing::BucketsV1 {
            let target = self.bucket_target(key).await?;
            self.reject_cascade(target, deleting).await?;
            let condition = self.write_guard(key);
            statement.sql.push_str(" AND ");
            statement.sql.push_str(&condition);
            let response = self.execute_change(target, statement).await?;
            if response.rows_affected == 0 {
                super::buckets::check(target.query.database(), &condition).await?;
            }
            return Ok(response);
        }

        let target = self.write_target(key).await?;
        self.reject_cascade(target, deleting).await?;
        target.query.execute(statement).await
    }

    async fn write_target(&self, key: &str) -> Result<&Shard, DatabaseError> {
        let schema = self.validate_shards().await?;
        self.directory
            .verification(self.shards[0].query.database())
            .await
            .map_err(binding_error)?;
        let target = match self.directory.lookup(key).await.map_err(binding_error)? {
            Some(binding) => self.binding(&binding)?,
            None => self.locate_unmapped(key, stable_hash(key)).await?,
        };
        for shard in &self.shards {
            if shard.identity != target.identity && self.contains(shard, key).await? {
                return Err(binding_error("D1 key exists outside its write destination"));
            }
        }

        // Finish all fallible cross-database checks before the single write.
        self.verify_layout().await?;
        let database = target.query.database();
        self.verified_owner(target).await?;
        if validated_schema(database, &self.topology)
            .await
            .map_err(binding_error)?
            != schema
        {
            return Err(binding_error("D1 table changed during write preparation"));
        }
        Ok(target)
    }

    async fn reject_cascade(&self, target: &Shard, deleting: bool) -> Result<(), DatabaseError> {
        let database = target.query.database();
        // A child table can cascade back into the logical table and move
        // a primary key even when no assignment names it. Stop at the first
        // mutating edge, including self-references and indirect cycles.
        let cascade = database
            .prepare(
                "SELECT 1 AS unsafe_action FROM sqlite_schema AS child
                 JOIN pragma_foreign_key_list(child.name) AS fk
                 WHERE child.type = 'table' AND fk.[table] = ?1 COLLATE NOCASE
                   AND CASE WHEN ?2 THEN fk.on_delete ELSE fk.on_update END
                       NOT IN ('NO ACTION', 'RESTRICT') LIMIT 1",
            )
            .bind(&[
                self.topology.table.as_str().into(),
                i32::from(deleting).into(),
            ])
            .map_err(binding_error)?
            .first::<u32>(Some("unsafe_action"))
            .await
            .map_err(binding_error)?;
        if cascade.is_some() {
            return Err(binding_error(
                "Sharded D1 writes cannot cascade to other rows",
            ));
        }
        Ok(())
    }
}

fn validate_assignments(assignments: &str, count: usize, key: &str) -> Result<(), DatabaseError> {
    let mut names = BTreeSet::new();
    for assignment in assignments.split(", ") {
        let name = assignment
            .strip_suffix(" = ?")
            .and_then(column_name)
            .ok_or_else(|| binding_error("Sharded D1 updates require bound column values"))?;
        if name.eq_ignore_ascii_case(key) || !names.insert(name.to_ascii_lowercase()) {
            return Err(binding_error(
                "Sharded D1 updates cannot change the key or repeat a column",
            ));
        }
    }
    if names.len() != count {
        return Err(binding_error(
            "D1 update bindings do not match the assignments",
        ));
    }
    Ok(())
}

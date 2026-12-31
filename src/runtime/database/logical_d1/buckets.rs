use super::{
    D1Database, DatabaseError, LogicalTable, Shard, ShardMarker, SqliteStatement, binding_error,
    stable_hash, validated_schema,
};

use crate::bucket_map::BUCKETS;

// A published bucket shard must already have every marker. Never attempt
// to reclaim or repair it during boot, even if its binding name is unchanged.
pub(super) async fn validate_published(
    database: &D1Database,
    marker: &ShardMarker,
    owner: &str,
    base: usize,
    generation: usize,
) -> Result<(), DatabaseError> {
    let ready = database
        .prepare(format!(
            "SELECT 1 AS ready FROM _laravel_d1_identity JOIN _laravel_d1_owner USING (singleton)
         WHERE singleton = 1 AND binding = ?1 AND identity = ?2 AND owner = ?3
           AND partition_key IS NULL AND {}",
            guard(base, generation)
        ))
        .bind(&[
            marker.binding.as_str().into(),
            marker.identity.as_str().into(),
            owner.into(),
        ])
        .map_err(binding_error)?
        .first::<u32>(Some("ready"))
        .await
        .map_err(binding_error)?;
    if ready != Some(1) || marker.partition_key.is_some() {
        return Err(binding_error("Invalid published D1 bucket shard"));
    }
    Ok(())
}

// The first generation distributes buckets round-robin. The base size and
// generation encode the map without storing a placement for every model.
pub(super) async fn initialize(database: &D1Database, base: usize) -> Result<(), DatabaseError> {
    database
        .batch(vec![
            database.prepare(
                "CREATE TABLE IF NOT EXISTS _laravel_d1_buckets (
                    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                    base INTEGER NOT NULL, generation INTEGER NOT NULL
                )",
            ),
            database
                .prepare(
                    "INSERT INTO _laravel_d1_buckets VALUES (1, ?1, ?1)
                 ON CONFLICT(singleton) DO NOTHING",
                )
                .bind(&[(base as u32).into()])
                .map_err(binding_error)?,
        ])
        .await
        .map_err(binding_error)?;
    check(database, &guard(base, base)).await
}

// A missing publication or a data-seeding migration must never turn
// existing rows into a fresh, implicitly trusted distribution.
pub(super) async fn require_empty(database: &D1Database, table: &str) -> Result<(), DatabaseError> {
    let present = database
        .prepare(format!("SELECT 1 AS present FROM `{table}` LIMIT 1"))
        .first::<u32>(Some("present"))
        .await
        .map_err(binding_error)?;
    if present.is_some() {
        return Err(binding_error("A new D1 bucket layout needs empty tables"));
    }
    Ok(())
}

fn guard(base: usize, generation: usize) -> String {
    format!(
        "EXISTS (SELECT 1 FROM _laravel_d1_buckets
        WHERE singleton = 1 AND base = {base} AND generation = {generation})"
    )
}

pub(super) async fn check(database: &D1Database, condition: &str) -> Result<(), DatabaseError> {
    let ready = database
        .prepare(format!("SELECT {condition} AS ready"))
        .first::<u32>(Some("ready"))
        .await
        .map_err(binding_error)?;
    if ready != Some(1) {
        return Err(binding_error("D1 bucket generation is inactive"));
    }
    Ok(())
}

impl LogicalTable {
    pub(super) fn generation_guard(&self) -> String {
        guard(self.initial_shards, self.shards.len())
    }

    pub(super) async fn check_generation(&self, shard: &Shard) -> Result<(), DatabaseError> {
        check(shard.query.database(), &self.generation_guard()).await
    }

    pub(super) async fn bucket_target(&self, key: &str) -> Result<&Shard, DatabaseError> {
        self.verify_layout().await?;
        let bucket = stable_hash(key) % BUCKETS;
        let index = usize::from(self.owners[bucket]);
        let target = &self.shards[index];
        let database = target.query.database();
        let owner = self.verified_owner(target).await?;
        self.directory
            .verify_owner(&owner)
            .await
            .map_err(binding_error)?;
        let schema = validated_schema(database, &self.topology)
            .await
            .map_err(binding_error)?;
        let first = &self.shards[0];
        if first.identity != target.identity
            && (self.verified_owner(first).await? != owner
                || validated_schema(first.query.database(), &self.topology)
                    .await
                    .map_err(binding_error)?
                    != schema)
        {
            return Err(binding_error("D1 bucket owner or schema changed"));
        }
        Ok(target)
    }

    pub(super) fn fence_insert(
        statement: &mut SqliteStatement,
        condition: &str,
    ) -> Result<(), DatabaseError> {
        // Only the validated, single-row VALUES form reaches this branch.
        // Keep RETURNING and the local fence in the same statement.
        let (columns, values) = statement
            .sql
            .split_once(") values (")
            .ok_or_else(|| binding_error("Invalid D1 bucket insert"))?;
        let (values, returning) = values
            .split_once(')')
            .ok_or_else(|| binding_error("Invalid D1 bucket values"))?;
        statement.sql = format!("{columns}) select {values} where {condition}{returning}");
        Ok(())
    }
}

use super::{
    D1Database, DatabaseError, Layout, LogicalTable, Routing, Shard, ShardMarker, SqliteStatement,
    binding_error, stable_hash, validated_schema,
};

const BUCKETS: usize = 16_384;

pub(super) fn check_layout(layout: &Layout, count: usize) -> Result<(), DatabaseError> {
    if count > BUCKETS
        || count > layout.initial_shards + 1
        || (!layout.shards.is_empty() && count != layout.shards.len())
    {
        return Err(binding_error(
            "D1 buckets require the exact published layout",
        ));
    }
    Ok(())
}

// A published bucket shard must already have every marker. Never attempt
// to reclaim or repair it during boot, even if its binding name is unchanged.
pub(super) async fn validate_published(
    database: &D1Database,
    marker: &ShardMarker,
    index: usize,
    owner: &str,
    base: usize,
    generation: usize,
) -> Result<(), DatabaseError> {
    let ready = database
        .prepare(format!(
            "SELECT 1 AS ready FROM _laravel_d1_identity JOIN _laravel_d1_owner USING (singleton)
         WHERE singleton = 1 AND binding = ?1 AND identity = ?2 AND owner = ?3
           AND partition_key IS NULL AND {}",
            guard(base, generation, index < base)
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
    check(database, &guard(base, base, false)).await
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

// A negative base marks a source that is copying its final bucket range.
// Older builds require a positive generation and cannot write through it.
// The destination always requires its own positive generation.
fn guard(base: usize, generation: usize, allow_copy: bool) -> String {
    let condition = if cfg!(feature = "d1-bucket-move-fixture") && allow_copy {
        format!("generation IN ({generation}, -{base})")
    } else {
        format!("generation = {generation}")
    };
    format!(
        "EXISTS (SELECT 1 FROM _laravel_d1_buckets
        WHERE singleton = 1 AND base = {base} AND {condition})"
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
    fn read_guard(&self, shard: &Shard) -> String {
        let source = self.shards.len() == self.initial_shards
            || self.shards[self.initial_shards].identity != shard.identity;
        guard(self.initial_shards, self.shards.len(), source)
    }

    // An expanded scan cannot include any source with obsolete copies.
    pub(super) fn generation_predicate(&self) -> String {
        match self.topology.routing {
            Routing::Directory => String::new(),
            Routing::BucketsV1 => {
                let base = self.initial_shards;
                let count = self.shards.len();
                format!(" AND {}", guard(base, count, count == base))
            }
        }
    }

    pub(super) async fn check_generation(&self, shard: &Shard) -> Result<(), DatabaseError> {
        check(shard.query.database(), &self.read_guard(shard)).await
    }

    async fn point_owner(&self, shard: &Shard) -> Result<String, DatabaseError> {
        self.owner_with_guard(shard, &format!(" AND {}", self.read_guard(shard)))
            .await
    }

    fn moves(&self, bucket: usize) -> bool {
        bucket >= BUCKETS - BUCKETS / (self.initial_shards + 1)
    }

    pub(super) fn write_guard(&self, key: &str) -> String {
        let moving = self.moves(stable_hash(key) % BUCKETS);
        guard(self.initial_shards, self.shards.len(), !moving)
    }

    pub(super) async fn bucket_target(&self, key: &str) -> Result<&Shard, DatabaseError> {
        self.verify_layout().await?;
        let bucket = stable_hash(key) % BUCKETS;
        // The only supported expansion transfers the last complete share
        // of buckets to one appended database. Other IDs keep their owners.
        let moved = self.shards.len() > self.initial_shards && self.moves(bucket);
        let index = if moved {
            self.initial_shards
        } else {
            bucket % self.initial_shards
        };
        let target = &self.shards[index];
        let database = target.query.database();
        let owner = self.point_owner(target).await?;
        self.directory
            .verify_owner(&owner)
            .await
            .map_err(binding_error)?;
        let schema = validated_schema(database, &self.topology)
            .await
            .map_err(binding_error)?;
        let first = &self.shards[0];
        if first.identity != target.identity
            && (self.point_owner(first).await? != owner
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

use std::{cell::RefCell, collections::BTreeMap, time::Duration};

use futures_util::lock::{Mutex, MutexGuard};
use laravel::{Application, foundation::ApplicationBuilder};
use serde::{Deserialize, Serialize};
use wasm_bindgen::JsValue;
use worker::{D1Database, Env, Error, HttpRequest, Response};

use super::D1Migrations;
use crate::WorkerBindings;

// A mutex waiter can be woken in the releasing request's I/O context.
// Keep each contending request alive with its own timer instead. Bound the
// wait so a stalled initializer cannot hang subsequent requests indefinitely.
pub(super) async fn initialization_guard<T>(state: &Mutex<T>) -> worker::Result<MutexGuard<'_, T>> {
    let mut delay = 1;
    let mut remaining = 15_000;
    loop {
        if let Some(guard) = state.try_lock() {
            return Ok(guard);
        }
        if remaining == 0 {
            return Err(Error::RustError(
                "Timed out waiting for D1 initialization".into(),
            ));
        }

        let wait = delay.min(remaining);
        worker::Delay::from(Duration::from_millis(wait)).await;
        remaining -= wait;
        delay = (delay * 2).min(100);
    }
}

#[derive(Debug)]
pub enum ShardedD1Error {
    EmptyPartition,
    UnknownPartition,
    NoCapacity,
    MissingBinding,
    ShardNotReady,
    IdentityMismatch,
    PartitionMismatch,
    Worker(Error),
}

impl std::fmt::Display for ShardedD1Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::EmptyPartition => f.write_str("A D1 partition key is required."),
            Self::UnknownPartition => f.write_str("The D1 partition does not exist."),
            Self::NoCapacity => f.write_str("No registered D1 shard is available."),
            Self::MissingBinding => {
                f.write_str("The D1 shard binding is missing from this deployment.")
            }
            Self::ShardNotReady => f.write_str("The assigned D1 shard is not registered."),
            Self::IdentityMismatch => {
                f.write_str("The D1 shard identity does not match the directory.")
            }
            Self::PartitionMismatch => {
                f.write_str("The D1 shard owner does not match the directory.")
            }
            Self::Worker(error) => error.fmt(f),
        }
    }
}

impl std::error::Error for ShardedD1Error {}

impl From<Error> for ShardedD1Error {
    fn from(error: Error) -> Self {
        Self::Worker(error)
    }
}

impl From<ShardedD1Error> for Error {
    fn from(error: ShardedD1Error) -> Self {
        match error {
            ShardedD1Error::Worker(error) => error,
            other => Error::RustError(other.to_string()),
        }
    }
}

type Result<T> = std::result::Result<T, ShardedD1Error>;

#[derive(Deserialize)]
struct ShardIdentity {
    binding: String,
    identity: String,
    state: i32,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
pub(super) struct ShardMarker {
    pub(super) binding: String,
    pub(super) identity: String,
    pub(super) partition_key: Option<String>,
}

// A binding name can point to a different database after a warm deployment.
// Only remember the identity after the selected database has migrated.
pub(crate) struct BindingMigrations(Mutex<Option<JsValue>>);

impl BindingMigrations {
    pub(crate) fn new() -> Self {
        Self(Mutex::new(None))
    }

    pub(crate) async fn boot(
        &self,
        builder: ApplicationBuilder,
        database: D1Database,
    ) -> worker::Result<Application> {
        let app = D1Migrations::boot_application(builder).await?;
        let mut ready = initialization_guard(&self.0).await?;
        if ready.as_ref() != Some(database.as_ref()) {
            D1Migrations::new("d1").migrate(&app).await?;
            *ready = Some(database.into());
        }
        Ok(app)
    }
}

enum DirectoryAccess {
    Register,
    Allocate,
    Read,
}

/// Routes each partition to a manually provisioned D1 database.
/// Keep one router per isolate and a dedicated directory database.
pub struct ShardedD1 {
    directory: &'static str,
    ready_directory: RefCell<Option<JsValue>>,
    shards: Vec<(&'static str, BindingMigrations)>,
}

impl ShardedD1 {
    pub fn new(directory: &'static str, bindings: &[&'static str]) -> Self {
        Self {
            directory,
            ready_directory: RefCell::new(None),
            shards: bindings
                .iter()
                .map(|&binding| (binding, BindingMigrations::new()))
                .collect(),
        }
    }

    /// Initialize an empty shard, or retry a previous registration. Only call
    /// this from a trusted operator path. A shard becomes ready after migration.
    pub async fn register_shard(
        &self,
        app: ApplicationBuilder,
        env: &Env,
        binding: &str,
    ) -> Result<()> {
        let (name, migrations) = self.configured_shard(binding)?;
        Self::protect_default(env).await?;
        let database = Self::bound_database(env, name)?;
        let directory = self.directory(env, DirectoryAccess::Register).await?;
        let mut ready = initialization_guard(&migrations.0).await?;

        let owner = Self::directory_owner(&directory, "partitions").await?;
        let registered = Self::registered_shard(&directory, name).await?;
        let marker = Self::initialize_shard(
            &database,
            name,
            &owner,
            registered.as_ref().map(|shard| shard.identity.as_str()),
        )
        .await?;
        let shard = match registered {
            Some(shard) => shard,
            None => {
                directory
                    .prepare(
                        "INSERT INTO _laravel_d1_shards (binding, identity)
                         VALUES (?1, ?2) ON CONFLICT DO NOTHING",
                    )
                    .bind(&[name.into(), marker.identity.into()])?
                    .run()
                    .await?;
                Self::registered_shard(&directory, name)
                    .await?
                    .ok_or(ShardedD1Error::IdentityMismatch)?
            }
        };
        Self::verify_identity(&database, &shard.binding, &shard.identity).await?;

        // A claim and the transition out of the allocation pool both use
        // conditional writes in the directory. Whichever commits first wins.
        let attempt = Self::begin_registration(&directory, &shard).await?;
        *ready = None;
        D1Migrations::new("d1")
            .boot(WorkerBindings::new(app, env).d1("d1", name)?.finish())
            .await?;
        *ready = Some(database.into());

        // A slower, superseded registration must not undo a later failure.
        let result = directory
            .prepare(
                "UPDATE _laravel_d1_shards SET state = 2
                 WHERE binding = ?1 AND identity = ?2 AND EXISTS (
                     SELECT 1 FROM _laravel_d1_registrations WHERE binding = ?1 AND attempt = ?3
                 )",
            )
            .bind(&[name.into(), shard.identity.as_str().into(), attempt.into()])?
            .run()
            .await?;
        if result.meta()?.and_then(|meta| meta.changes) != Some(1) {
            return Err(ShardedD1Error::ShardNotReady);
        }
        Ok(())
    }

    async fn begin_registration(directory: &D1Database, shard: &ShardIdentity) -> Result<String> {
        #[derive(Deserialize)]
        struct Registration {
            attempt: String,
        }

        let binding = shard.binding.as_str();
        let quarantine = directory
            .prepare(
                "UPDATE _laravel_d1_shards SET state = 1
                 WHERE binding = ?1 AND identity = ?2 AND NOT EXISTS (
                     SELECT 1 FROM _laravel_d1_placements WHERE binding = ?1
                 )",
            )
            .bind(&[binding.into(), shard.identity.as_str().into()])?;
        let register = directory
            .prepare(
                "INSERT INTO _laravel_d1_registrations (binding, attempt)
                 SELECT binding, lower(hex(randomblob(16))) FROM _laravel_d1_shards
                 WHERE binding = ?1 AND identity = ?2
                 ON CONFLICT(binding) DO UPDATE SET attempt = excluded.attempt RETURNING attempt",
            )
            .bind(&[binding.into(), shard.identity.as_str().into()])?;
        let results = directory.batch(vec![quarantine, register]).await?;
        results
            .last()
            .ok_or(ShardedD1Error::ShardNotReady)?
            .results::<Registration>()?
            .pop()
            .map(|registration| registration.attempt)
            .ok_or(ShardedD1Error::IdentityMismatch)
    }

    /// Assign a ready shard from an authorized application creation flow.
    /// Retrying the same key returns the existing assignment.
    pub async fn create_partition(&self, env: &Env, partition: &str) -> Result<()> {
        Self::validate_partition(partition)?;
        let directory = self.directory(env, DirectoryAccess::Allocate).await?;
        if let Some(shard) = Self::placement(&directory, partition).await? {
            return self.confirm_partition(env, &shard, partition).await;
        }

        for shard in self.available_shards(env, &directory).await? {
            directory
                .prepare(
                    "INSERT INTO _laravel_d1_placements (partition_key, binding)
                     SELECT ?1, binding FROM _laravel_d1_shards
                     WHERE binding = ?2 AND identity = ?3 AND state = 2
                     ON CONFLICT DO NOTHING",
                )
                .bind(&[
                    partition.into(),
                    shard.binding.as_str().into(),
                    shard.identity.as_str().into(),
                ])?
                .run()
                .await?;
            if let Some(assigned) = Self::placement(&directory, partition).await? {
                return self.confirm_partition(env, &assigned, partition).await;
            }
        }

        // A concurrent retry may have claimed a shard after our first lookup.
        let assigned = Self::placement(&directory, partition)
            .await?
            .ok_or(ShardedD1Error::NoCapacity)?;
        self.confirm_partition(env, &assigned, partition).await
    }

    // Check every apparently free database before choosing one. A directory
    // restore can hide a physical owner later in the configured binding list.
    async fn available_shards(
        &self,
        env: &Env,
        directory: &D1Database,
    ) -> Result<Vec<ShardIdentity>> {
        #[derive(Deserialize)]
        struct Registration {
            #[serde(flatten)]
            shard: ShardIdentity,
            partition_key: Option<String>,
        }

        let mut registrations = directory
            .prepare(
                "SELECT shard.*, placement.partition_key FROM _laravel_d1_shards AS shard
                 LEFT JOIN _laravel_d1_placements AS placement USING (binding)",
            )
            .all()
            .await?
            .results::<Registration>()?
            .into_iter()
            .map(|entry| (entry.shard.binding.clone(), entry))
            .collect::<BTreeMap<_, _>>();

        let mut available = Vec::new();
        for &(name, _) in &self.shards {
            let entry = registrations.remove(name);
            if entry
                .as_ref()
                .is_some_and(|row| row.partition_key.is_some())
            {
                continue;
            }

            // Even the registration may have been lost in a directory restore.
            let database = Self::bound_database(env, name)?;
            let marker = match &entry {
                Some(row) => Self::verify_identity(&database, name, &row.shard.identity).await?,
                None => {
                    let Some(marker) = Self::marker(&database).await? else {
                        continue;
                    };
                    marker
                }
            };
            if let Some(owner) = marker.partition_key {
                // A concurrent claim commits its directory row before writing
                // the physical marker. Only a matching placement is safe.
                let current = Self::placement(directory, &owner).await?;
                if !current.is_some_and(|row| {
                    row.binding == marker.binding && row.identity == marker.identity
                }) {
                    return Err(ShardedD1Error::PartitionMismatch);
                }
            } else if let Some(row) = entry
                && row.shard.state == 2
            {
                available.push(row.shard);
            }
        }
        if registrations
            .values()
            .any(|row| row.partition_key.is_none())
        {
            return Err(ShardedD1Error::MissingBinding);
        }
        Ok(available)
    }

    /// Boot Laravel on an existing, authorized partition. This never allocates a shard.
    pub async fn open_partition(
        &self,
        app: ApplicationBuilder,
        env: &Env,
        partition: &str,
    ) -> Result<Application> {
        Self::validate_partition(partition)?;
        let directory = self.directory(env, DirectoryAccess::Read).await?;
        let shard = Self::placement(&directory, partition)
            .await?
            .ok_or(ShardedD1Error::UnknownPartition)?;
        let database = self.placement_database(env, &shard)?;
        let marker = Self::verify_identity(&database, &shard.binding, &shard.identity).await?;
        if marker.partition_key.as_deref() != Some(partition) {
            return Err(ShardedD1Error::PartitionMismatch);
        }
        let (name, migrations) = self.configured_shard(&shard.binding)?;
        let app = WorkerBindings::new(app, env).d1("d1", name)?.finish();
        Ok(migrations.boot(app, database).await?)
    }

    pub async fn fetch(
        &self,
        app: ApplicationBuilder,
        request: HttpRequest,
        env: Env,
        partition: &str,
    ) -> Result<Response> {
        let app = self.open_partition(app, &env, partition).await?;
        Ok(crate::runtime::http::incoming::route(app, request, env)
            .await?
            .try_into()?)
    }

    fn validate_partition(partition: &str) -> Result<()> {
        if partition.trim().is_empty() {
            return Err(ShardedD1Error::EmptyPartition);
        }
        Ok(())
    }

    fn configured_shard(&self, binding: &str) -> Result<(&'static str, &BindingMigrations)> {
        self.shards
            .iter()
            .find(|(name, _)| *name == binding && *name != self.directory)
            .map(|(name, migrations)| (*name, migrations))
            .ok_or(ShardedD1Error::MissingBinding)
    }

    fn bound_database(env: &Env, binding: &str) -> Result<D1Database> {
        env.d1(binding).map_err(|_| ShardedD1Error::MissingBinding)
    }

    pub(crate) async fn check_default(env: &Env) -> Result<D1Database> {
        let database = Self::bound_database(env, "DB")?;
        Self::check_unowned(&database).await?;
        Ok(database)
    }

    pub(super) async fn check_unowned(database: &D1Database) -> Result<()> {
        if Self::marker(database).await?.is_some() {
            return Err(ShardedD1Error::IdentityMismatch);
        }
        Ok(())
    }

    // Two binding names can resolve to the same physical D1 database. Mark the
    // default before any empty-shard claim, even when it has no migrations yet.
    pub(super) async fn protect_default(env: &Env) -> Result<()> {
        if !js_sys::Reflect::has(env, &"DB".into()).map_err(Error::from)? {
            return Ok(());
        }
        Self::check_default(env)
            .await?
            .prepare(
                "CREATE TABLE IF NOT EXISTS _laravel_d1_default (singleton INTEGER PRIMARY KEY)",
            )
            .run()
            .await?;
        Ok(())
    }

    // Before the first claim there is no owner to compare. D1 exposes no
    // physical database ID, and two bindings can wrap the same empty database.
    // Use a unique table so concurrent initializers never remove each other's probe.
    pub(super) async fn check_fresh_directory<'a>(
        directory: &D1Database,
        databases: impl IntoIterator<Item = &'a D1Database>,
    ) -> Result<()> {
        let probe = format!("_laravel_d1_probe_{:x}", js_sys::Math::random().to_bits());
        directory
            .prepare(format!("CREATE TABLE {probe} (id INTEGER)"))
            .run()
            .await?;
        let check = async {
            for database in databases {
                let found = database
                    .prepare("SELECT 1 AS present FROM sqlite_schema WHERE name = ?1")
                    .bind(&[probe.as_str().into()])?
                    .first::<u32>(Some("present"))
                    .await?;
                if found.is_some() {
                    return Err(ShardedD1Error::IdentityMismatch);
                }
            }
            Ok(())
        }
        .await;
        directory
            .prepare(format!("DROP TABLE {probe}"))
            .run()
            .await?;
        check
    }

    async fn directory(&self, env: &Env, access: DirectoryAccess) -> Result<D1Database> {
        let directory = Self::bound_database(env, self.directory)?;
        if self.ready_directory.borrow().as_ref() == Some(directory.as_ref()) {
            return Ok(directory);
        }

        Self::check_unowned(&directory).await?;
        let tables = directory
            .prepare("SELECT count(*) AS total FROM sqlite_schema WHERE type = 'table'
                      AND name IN ('_laravel_d1_shards', '_laravel_d1_placements', '_laravel_d1_registrations')")
            .first::<u32>(Some("total"))
            .await?
            .ok_or(ShardedD1Error::IdentityMismatch)?;

        // A read may come from an older router that cannot see a future shard.
        // Only registration can initialize a directory or add missing tables.
        if tables < 3 {
            match access {
                DirectoryAccess::Read if tables == 0 => {
                    return Err(ShardedD1Error::UnknownPartition);
                }
                DirectoryAccess::Allocate if tables == 0 => return Err(ShardedD1Error::NoCapacity),
                DirectoryAccess::Read | DirectoryAccess::Allocate => return Ok(directory),
                DirectoryAccess::Register => {}
            }
            if tables == 0 {
                let databases = self
                    .shards
                    .iter()
                    .map(|(name, _)| Self::bound_database(env, name))
                    .collect::<Result<Vec<_>>>()?;
                Self::check_fresh_directory(&directory, &databases).await?;
            }

            directory
                .batch(vec![
                    directory.prepare(
                        "CREATE TABLE IF NOT EXISTS _laravel_d1_shards (
                            binding TEXT PRIMARY KEY NOT NULL,
                            identity TEXT UNIQUE NOT NULL,
                            state INTEGER NOT NULL DEFAULT 1 CHECK (state IN (1, 2))
                        )",
                    ),
                    directory.prepare(
                        "CREATE TABLE IF NOT EXISTS _laravel_d1_registrations (
                            binding TEXT PRIMARY KEY NOT NULL,
                            attempt TEXT NOT NULL
                        )",
                    ),
                    directory.prepare(
                        "CREATE TABLE IF NOT EXISTS _laravel_d1_placements (
                            partition_key TEXT PRIMARY KEY NOT NULL,
                            binding TEXT UNIQUE NOT NULL
                        )",
                    ),
                ])
                .await?;
        }
        self.ready_directory
            .replace(Some(directory.as_ref().clone()));
        Ok(directory)
    }

    async fn registered_shard(directory: &D1Database, name: &str) -> Result<Option<ShardIdentity>> {
        Ok(directory
            .prepare("SELECT * FROM _laravel_d1_shards WHERE binding = ?1")
            .bind(&[name.into()])?
            .first(None)
            .await?)
    }

    // Each directory issues a stable, independent owner for each routing mode and table.
    pub(super) async fn directory_owner(directory: &D1Database, scope: &str) -> Result<String> {
        directory
            .batch(vec![
                directory.prepare(
                    "CREATE TABLE IF NOT EXISTS _laravel_d1_owners (
                        scope TEXT PRIMARY KEY NOT NULL,
                        owner TEXT UNIQUE NOT NULL
                    )",
                ),
                directory
                    .prepare(
                        "INSERT INTO _laravel_d1_owners (scope, owner)
                         VALUES (?1, lower(hex(randomblob(16)))) ON CONFLICT(scope) DO NOTHING",
                    )
                    .bind(&[scope.into()])?,
            ])
            .await?;
        directory
            .prepare("SELECT owner FROM _laravel_d1_owners WHERE scope = ?1")
            .bind(&[scope.into()])?
            .first(Some("owner"))
            .await?
            .ok_or(ShardedD1Error::IdentityMismatch)
    }

    pub(super) async fn initialize_shard(
        database: &D1Database,
        binding: &str,
        owner: &str,
        published: Option<&str>,
    ) -> Result<ShardMarker> {
        // Avoid leaving metadata behind in a foreign database. The batch below
        // repeats the empty-schema check atomically with the ownership claim.
        let foreign = database.prepare(
            "SELECT 1 AS present FROM sqlite_schema
             WHERE name != '_cf_KV' AND name NOT GLOB 'sqlite_*'
               AND NOT EXISTS (
                   SELECT 1 FROM sqlite_schema WHERE name = '_laravel_d1_identity' AND type = 'table'
               ) LIMIT 1",
        ).first::<u32>(Some("present")).await?;
        if foreign.is_some() {
            return Err(ShardedD1Error::IdentityMismatch);
        }
        let published = published.map_or(wasm_bindgen::JsValue::NULL, Into::into);

        // Claim and mint in one transaction. A legacy marker may acquire an owner
        // only through the directory that already recorded its physical identity.
        let create_identity = database.prepare(
            "CREATE TABLE IF NOT EXISTS _laravel_d1_identity (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                binding TEXT NOT NULL,
                identity TEXT NOT NULL,
                partition_key TEXT
            )",
        );
        let create_owner = database.prepare(
            "CREATE TABLE IF NOT EXISTS _laravel_d1_owner (
                singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                owner TEXT NOT NULL
            )",
        );
        let claim = database
            .prepare(
                "INSERT INTO _laravel_d1_owner (singleton, owner)
                 SELECT 1, ?1 WHERE EXISTS (
                     SELECT 1 FROM _laravel_d1_identity WHERE binding = ?2 AND identity = ?3
                 ) OR (?3 IS NULL AND NOT EXISTS (SELECT 1 FROM _laravel_d1_identity)
                     AND NOT EXISTS (
                         SELECT 1 FROM sqlite_schema WHERE name NOT IN
                         ('_laravel_d1_identity', '_laravel_d1_owner', '_cf_KV')
                         AND name NOT GLOB 'sqlite_*'
                     ))
                 ON CONFLICT(singleton) DO NOTHING",
            )
            .bind(&[owner.into(), binding.into(), published.clone()])?;
        let mint = database
            .prepare(
                "INSERT INTO _laravel_d1_identity (singleton, binding, identity)
                 SELECT 1, ?1, lower(hex(randomblob(16))) FROM _laravel_d1_owner
                 WHERE owner = ?2 AND ?3 IS NULL ON CONFLICT(singleton) DO NOTHING",
            )
            .bind(&[binding.into(), owner.into(), published.clone()])?;
        database
            .batch(vec![create_identity, create_owner, claim, mint])
            .await?;

        database
            .prepare(
                "SELECT binding, identity, partition_key FROM _laravel_d1_identity
                 JOIN _laravel_d1_owner USING (singleton)
                 WHERE owner = ?1 AND binding = ?2 AND (?3 IS NULL OR identity = ?3)",
            )
            .bind(&[owner.into(), binding.into(), published])?
            .first(None)
            .await?
            .ok_or(ShardedD1Error::IdentityMismatch)
    }

    async fn placement(directory: &D1Database, partition: &str) -> Result<Option<ShardIdentity>> {
        Ok(directory
            .prepare(
                "SELECT placement.binding, COALESCE(shard.identity, '') AS identity,
                        COALESCE(shard.state, 0) AS state
                 FROM _laravel_d1_placements AS placement
                 LEFT JOIN _laravel_d1_shards AS shard ON shard.binding = placement.binding
                 WHERE placement.partition_key = ?1",
            )
            .bind(&[partition.into()])?
            .first(None)
            .await?)
    }

    fn placement_database(&self, env: &Env, shard: &ShardIdentity) -> Result<D1Database> {
        if shard.state != 2 {
            return Err(ShardedD1Error::ShardNotReady);
        }
        let (name, _) = self.configured_shard(&shard.binding)?;
        Self::bound_database(env, name)
    }

    async fn confirm_partition(
        &self,
        env: &Env,
        shard: &ShardIdentity,
        partition: &str,
    ) -> Result<()> {
        let database = self.placement_database(env, shard)?;
        let marker = Self::verify_identity(&database, &shard.binding, &shard.identity).await?;
        if let Some(owner) = marker.partition_key {
            return if owner == partition {
                Ok(())
            } else {
                Err(ShardedD1Error::PartitionMismatch)
            };
        }

        // The directory claim is already committed. A retry can finish this write.
        database
            .prepare(
                "UPDATE _laravel_d1_identity SET partition_key = ?1
                 WHERE singleton = 1 AND identity = ?2 AND partition_key IS NULL",
            )
            .bind(&[partition.into(), shard.identity.as_str().into()])?
            .run()
            .await?;
        let marker = Self::verify_identity(&database, &shard.binding, &shard.identity).await?;
        if marker.partition_key.as_deref() != Some(partition) {
            return Err(ShardedD1Error::PartitionMismatch);
        }
        Ok(())
    }

    pub(super) async fn verify_identity(
        database: &D1Database,
        binding: &str,
        identity: &str,
    ) -> Result<ShardMarker> {
        Self::marker(database)
            .await?
            .filter(|marker| marker.binding == binding && marker.identity == identity)
            .ok_or(ShardedD1Error::IdentityMismatch)
    }

    pub(super) async fn marker(database: &D1Database) -> Result<Option<ShardMarker>> {
        let table = database
            .prepare("SELECT 1 AS present FROM sqlite_schema WHERE name = '_laravel_d1_identity' AND type = 'table'")
            .first::<u32>(Some("present"))
            .await?;
        if table.is_none() {
            return Ok(None);
        }
        Ok(database
            .prepare(
                "SELECT binding, identity, partition_key FROM _laravel_d1_identity WHERE singleton = 1",
            )
            .first(None)
            .await?)
    }
}

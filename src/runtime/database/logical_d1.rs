mod directory;

use std::{collections::BTreeSet, rc::Rc};

use directory::{Directory, Layout};
use futures_util::{future::BoxFuture, lock::Mutex};
use laravel::{
    config::database::ConnectionConfig,
    container::Container,
    db::{
        DatabaseError, DatabaseManager, Migrations, Migrator, SqliteBinding, SqliteCell,
        SqliteResponse, SqliteStatement,
    },
    foundation::ApplicationBuilder,
};
use serde::Deserialize;
use wasm_bindgen::JsValue;
use worker::{
    D1Database, Env, Error,
    send::{SendFuture, SendWrapper},
};

use super::{
    D1Sqlite, binding_error,
    sharded_d1::{ShardMarker, ShardedD1, initialization_guard},
};

#[derive(Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Topology {
    connection: String,
    table: String,
    key: String,
    directory: String,
    bindings: Vec<String>,
}

// A binding-only deployment can reuse an isolate. Compare JS object identities
// as well as names, and never use a cached handle to issue database requests.
struct Initialized {
    topology: Topology,
    bindings: Vec<JsValue>,
    layout: Layout,
}

thread_local! {
    static INITIALIZED: Rc<Mutex<Option<Initialized>>> = Rc::new(Mutex::new(None));
}

pub(crate) fn configure(app: ApplicationBuilder, env: &Env) -> worker::Result<ApplicationBuilder> {
    const CONFIG: &str = "D1_TABLE_SHARDS";
    if !js_sys::Reflect::has(env, &CONFIG.into()).map_err(Error::from)? {
        return Ok(app);
    }
    let topology: Topology = env.object_var(CONFIG)?;
    if [&topology.connection, &topology.table, &topology.key]
        .into_iter()
        .any(|name| !identifier(name))
        || topology.connection == "d1"
        || topology.bindings.len() < 2
        || topology.bindings.iter().collect::<BTreeSet<_>>().len() != topology.bindings.len()
        || topology
            .bindings
            .iter()
            .any(|name| name == &topology.directory || name == "DB")
    {
        return Err(Error::RustError(
            "Invalid D1_TABLE_SHARDS configuration".into(),
        ));
    }

    let env = SendWrapper::new(env.clone());
    Ok(app.booted(move |app| {
        SendFuture::new(async move {
            let databases = topology
                .bindings
                .iter()
                .map(|name| env.d1(name).map(D1Sqlite::new))
                .collect::<worker::Result<Vec<_>>>()
                .map_err(binding_error)?;
            let directory = env.d1(&topology.directory).map_err(binding_error)?;
            let mut bindings = vec![
                JsValue::from(env.d1("DB").map_err(binding_error)?),
                directory.as_ref().clone(),
            ];
            bindings.extend(databases.iter().map(|db| db.database().as_ref().clone()));

            let directory = Directory::new(directory, topology.connection.clone());
            let cache = INITIALIZED.with(Rc::clone);
            let mut cached = initialization_guard(&cache).await.map_err(binding_error)?;
            let active = match cached.as_ref() {
                Some(active) if active.topology == topology && active.bindings == bindings => {
                    active
                }
                _ => {
                    *cached = None;
                    ShardedD1::protect_default(&env)
                        .await
                        .map_err(binding_error)?;
                    let layout = prepare_shards(&app, &directory, &topology, &databases).await?;
                    cached.insert(Initialized {
                        topology: topology.clone(),
                        bindings,
                        layout,
                    })
                }
            };
            let layout = &active.layout;
            let shards = databases
                .into_iter()
                .zip(&layout.shards)
                .map(|(database, identity)| Shard {
                    query: database,
                    identity: identity.clone(),
                })
                .collect();
            let published_sizes = layout.published_sizes.clone();
            drop(cached);
            app.resolve::<DatabaseManager>().await?.add_sqlite_binding(
                &topology.connection,
                ConnectionConfig::new(format!("d1://{}", topology.connection)),
                LogicalTable {
                    topology: topology.clone(),
                    shards,
                    directory,
                    published_sizes,
                },
            );
            Ok::<_, laravel::Error>(())
        })
    }))
}

async fn prepare_shards(
    app: &Container,
    directory: &Directory,
    topology: &Topology,
    databases: &[D1Sqlite],
) -> laravel::Result<Layout> {
    let ledger = app.resolve::<Migrations>().await?;
    let catalog = ledger.for_connection(&topology.connection, false);
    if !catalog.has_connection_targets() {
        return Err(
            binding_error("No migrations target the configured D1 shard connection").into(),
        );
    }

    let owner = directory
        .bootstrap(databases, topology)
        .await
        .map_err(binding_error)?;
    let manager = DatabaseManager::new(&app.config().database, &app.config().app.base_path);

    loop {
        let (previous, mut layout) = match directory.load(topology).await.map_err(binding_error)? {
            Some((stored, layout)) => (Some(stored), layout),
            None => (
                None,
                Layout {
                    initial_shards: databases.len(),
                    published_sizes: BTreeSet::new(),
                    shards: Vec::new(),
                },
            ),
        };
        let published_count = layout.shards.len();
        for (index, (database, name)) in databases.iter().zip(&topology.bindings).enumerate() {
            let published = layout
                .shards
                .get(index)
                .map(|shard| shard.identity.as_str());
            let marker = ShardedD1::initialize_shard(database.database(), name, &owner, published)
                .await
                .map_err(binding_error)?;
            if marker.partition_key.is_some() {
                return Err(binding_error("D1 shard already belongs to a partition").into());
            }
            if index >= published_count {
                layout.shards.push(marker);
            }
        }

        layout
            .check_history(databases[0].database())
            .await
            .map_err(binding_error)?;
        for (database, identity) in databases.iter().zip(&layout.shards) {
            manager.add_sqlite_binding(
                &topology.connection,
                ConnectionConfig::new(format!("d1://{}", identity.binding)),
                database.clone(),
            );
            Migrator {
                connection: manager.connection(&topology.connection)?,
                migrations: &catalog,
            }
            .migrate(|_| {})
            .await?;
            validated_schema(database.database(), topology)
                .await
                .map_err(binding_error)?;
        }

        // A database can receive rows only after its schema is ready and its identity is published.
        if layout.shards.len() == published_count
            || directory
                .publish(topology, previous.as_deref(), &layout)
                .await
                .map_err(binding_error)?
        {
            layout
                .record(databases[0].database())
                .await
                .map_err(binding_error)?;
            return Ok(layout);
        }
    }
}

// Routing hashes the exact text bytes. SQLite must enforce the same equality.
async fn validated_schema(database: &D1Database, topology: &Topology) -> worker::Result<String> {
    let schema = database
        .prepare(
            "SELECT tbl.sql AS definition FROM sqlite_schema AS tbl
             JOIN pragma_table_info(?1) AS column_info
             JOIN pragma_index_list(?1) AS idx ON idx.origin = 'pk'
             JOIN pragma_index_xinfo(idx.name) AS part ON part.cid = column_info.cid
             WHERE tbl.type = 'table' AND tbl.name = ?1 COLLATE NOCASE
               AND column_info.pk = 1 AND column_info.name = ?2
               AND upper(column_info.type) IN ('TEXT', 'VARCHAR') AND part.coll = 'BINARY'
               AND NOT EXISTS (SELECT 1 FROM pragma_table_info(?1) WHERE pk > 1)
               AND NOT EXISTS (
                   SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1 COLLATE NOCASE
               )",
        )
        .bind(&[topology.table.as_str().into(), topology.key.as_str().into()])?
        .first::<String>(Some("definition"))
        .await?;
    schema.ok_or_else(|| Error::RustError(
        "Sharded D1 requires a trigger-free table with a single text primary key using BINARY collation".into(),
    ))
}

async fn verified_owner(
    database: &D1Database,
    identity: &ShardMarker,
) -> Result<String, DatabaseError> {
    database
        .prepare(
            "SELECT owner FROM _laravel_d1_identity JOIN _laravel_d1_owner USING (singleton)
             WHERE singleton = 1
             AND binding = ?1 AND identity = ?2 AND partition_key IS NULL",
        )
        .bind(&[
            identity.binding.as_str().into(),
            identity.identity.as_str().into(),
        ])
        .map_err(binding_error)?
        .first(Some("owner"))
        .await
        .map_err(binding_error)?
        .ok_or_else(|| binding_error("D1 shard identity does not match the logical layout"))
}

struct Shard {
    query: D1Sqlite,
    identity: ShardMarker,
}

impl Shard {
    async fn read_models(&self, sql: &str) -> Result<SqliteResponse, DatabaseError> {
        self.query
            .query(SqliteStatement {
                sql: sql.to_owned(),
                bindings: Vec::new(),
            })
            .await
    }
}

struct LogicalTable {
    topology: Topology,
    shards: Vec<Shard>,
    directory: Directory,
    published_sizes: BTreeSet<usize>,
}

impl LogicalTable {
    async fn run(
        &self,
        mut statement: SqliteStatement,
        returns_rows: bool,
    ) -> Result<SqliteResponse, DatabaseError> {
        if returns_rows && self.is_model_scan(&statement) {
            return self.scan(&statement.sql).await;
        }

        let operation = self.operation(&statement).ok_or_else(|| {
            binding_error("Sharded D1 supports single-row inserts with an explicit text key, primary-key lookups and unfiltered model reads")
        })?;
        let key = operation.key();
        let hash = stable_hash(key);
        let shard = match self.directory.lookup(key).await.map_err(binding_error)? {
            Some(binding) => self.binding(&binding)?,
            None => {
                let target = self.locate_unmapped(key, hash).await?;
                match operation {
                    Operation::Find(_) => target,
                    Operation::Insert(_) => {
                        let binding = self
                            .directory
                            .reserve(key, &target.identity.binding)
                            .await
                            .map_err(binding_error)?;
                        self.binding(&binding)?
                    }
                }
            }
        };
        verified_owner(shard.query.database(), &shard.identity).await?;
        // A migration on another deployment may have changed a warm isolate's schema.
        if matches!(operation, Operation::Insert(_)) {
            validated_schema(shard.query.database(), &self.topology)
                .await
                .map_err(binding_error)?;
        }
        // The column can default to NOCASE even when its primary-key index is BINARY.
        // Only a validated equality predicate reaches this point.
        if matches!(operation, Operation::Find(_)) {
            statement.sql = statement.sql.replacen(" = ?", " COLLATE BINARY = ?", 1);
        }
        if returns_rows {
            shard.query.query(statement).await
        } else {
            shard.query.execute(statement).await
        }
    }

    // Model::all() selects the model's qualified columns, which may be a
    // subset of the physical table. Require its key exactly once.
    fn is_model_scan(&self, statement: &SqliteStatement) -> bool {
        if !statement.bindings.is_empty() {
            return false;
        }
        let table = &self.topology.table;
        let Some(fields) = statement
            .sql
            .strip_prefix("select ")
            .and_then(|sql| sql.strip_suffix(&format!(" from `{table}`")))
        else {
            return false;
        };

        let prefix = format!("`{table}`.");
        let mut columns = BTreeSet::new();
        let mut has_key = false;
        for field in fields.split(", ") {
            let Some(name) = field.strip_prefix(&prefix).and_then(column_name) else {
                return false;
            };
            if !columns.insert(name.to_ascii_lowercase()) {
                return false;
            }
            has_key |= name == self.topology.key;
        }
        has_key
    }

    // A warm isolate can predate an expansion. A restored directory can
    // also lag the layout recorded on the first shard (or vice versa).
    async fn verify_layout(&self) -> Result<(), DatabaseError> {
        let recorded = Layout::recorded(self.shards[0].query.database())
            .await
            .map_err(binding_error)?;
        let published = self
            .directory
            .load(&self.topology)
            .await
            .map_err(binding_error)?;
        let Some((_, live)) = published else {
            return Err(binding_error("No published D1 layout for this model"));
        };
        let identities = self.shards.iter().map(|shard| &shard.identity);
        if !live.shards.iter().eq(identities)
            || recorded.is_none_or(|history| history.shards != live.shards)
        {
            return Err(binding_error(
                "A full model read requires the complete published D1 layout",
            ));
        }
        Ok(())
    }

    async fn scan(&self, sql: &str) -> Result<SqliteResponse, DatabaseError> {
        let (first, rest) = self
            .shards
            .split_first()
            .ok_or_else(|| binding_error("No D1 shards available"))?;
        self.verify_layout().await?;

        let owner = verified_owner(first.query.database(), &first.identity).await?;
        self.directory
            .verify_owner(&owner)
            .await
            .map_err(binding_error)?;
        let schema = validated_schema(first.query.database(), &self.topology)
            .await
            .map_err(binding_error)?;
        let mut result = first.read_models(sql).await?;
        for shard in rest {
            let database = shard.query.database();
            if verified_owner(database, &shard.identity).await? != owner {
                return Err(binding_error("D1 shards have different owners"));
            }
            let definition = validated_schema(database, &self.topology)
                .await
                .map_err(binding_error)?;
            if definition != schema {
                return Err(binding_error("D1 shard table definitions differ"));
            }

            let response = shard.read_models(sql).await?;
            if result.columns != response.columns {
                return Err(binding_error("D1 shard result columns differ"));
            }
            result.rows.extend(response.rows);
        }

        let key = result
            .columns
            .iter()
            .position(|name| name == &self.topology.key)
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

        // Do not return an obsolete prefix if another deployment expanded during the read.
        self.verify_layout().await?;
        result.rows_affected = result.rows.len() as u64;
        Ok(result)
    }

    fn binding(&self, name: &str) -> Result<&Shard, DatabaseError> {
        self.shards
            .iter()
            .find(|shard| shard.identity.binding == name)
            .ok_or_else(|| {
                binding_error("The D1 binding for this record is not available in this deployment")
            })
    }

    // A missing placement can mean a legacy row, a new ID, or a stale directory.
    // Probe each distinct destination possible under append-only expansion.
    async fn locate_unmapped(&self, key: &str, hash: usize) -> Result<&Shard, DatabaseError> {
        let count = self.shards.len();
        let recorded = self.shards[0]
            .query
            .database()
            .prepare("SELECT shard_count FROM _laravel_d1_layout WHERE singleton = 1")
            .first::<usize>(Some("shard_count"))
            .await
            .map_err(binding_error)?;
        if recorded != Some(count) {
            return Err(binding_error(
                "Cannot route an unmapped ID without the full D1 shard layout",
            ));
        }

        let candidates = self
            .published_sizes
            .iter()
            .map(|size| hash % size)
            .collect::<BTreeSet<_>>();
        let current = &self.shards[hash % count];
        if candidates.len() == 1 {
            verified_owner(current.query.database(), &current.identity).await?;
            return Ok(current);
        }

        let mut found = None;
        for index in candidates {
            let shard = &self.shards[index];
            if !self.contains(shard, key).await? {
                continue;
            }
            if found.is_some() {
                return Err(binding_error("The same ID exists on multiple D1 shards"));
            }
            found = Some(shard);
        }
        Ok(found.unwrap_or(current))
    }

    async fn contains(&self, shard: &Shard, key: &str) -> Result<bool, DatabaseError> {
        // Combine the identity check and indexed probe in a single D1 request.
        // No marker row means a binding conflict, not a missing record.
        let sql = format!(
            "SELECT EXISTS(SELECT 1 FROM `{}` WHERE `{}` COLLATE BINARY = ?1) AS present
             FROM _laravel_d1_identity WHERE singleton = 1 AND binding = ?2
             AND identity = ?3 AND partition_key IS NULL",
            self.topology.table, self.topology.key
        );
        let present = shard
            .query
            .database()
            .prepare(sql)
            .bind(&[
                key.into(),
                shard.identity.binding.as_str().into(),
                shard.identity.identity.as_str().into(),
            ])
            .map_err(binding_error)?
            .first::<u32>(Some("present"))
            .await
            .map_err(binding_error)?
            .ok_or_else(|| binding_error("D1 shard identity mismatch during placement recovery"))?;
        Ok(present == 1)
    }

    fn operation<'a>(&self, statement: &'a SqliteStatement) -> Option<Operation<'a>> {
        let text = &statement.sql;
        let table = &self.topology.table;
        let key = &self.topology.key;
        let source = format!(" from `{table}` where ");
        if let Some((projection, predicate)) = text
            .strip_prefix("select ")
            .and_then(|select| select.split_once(&source))
        {
            let prefix = format!("`{table}`.");
            let columns_only = projection
                .split(", ")
                .all(|field| column_name(field.strip_prefix(&prefix).unwrap_or(field)).is_some());
            if projection != "*" && projection != format!("{prefix}*") && !columns_only {
                return None;
            }
            let predicate = predicate.strip_suffix(" limit 1").unwrap_or(predicate);
            let plain = format!("`{key}` = ?");
            let qualified = format!("{prefix}`{key}` = ?");
            return match statement.bindings.as_slice() {
                [SqliteCell::Text(value)] if predicate == plain || predicate == qualified => {
                    Some(Operation::Find(value))
                }
                _ => None,
            };
        }

        // Match only the query builder's one-row INSERT form. Every value must be bound.
        let insert = format!("insert into `{table}` (");
        let (columns, values) = text.strip_prefix(&insert)?.split_once(") values (")?;
        let (values, returning) = values.split_once(')')?;
        let columns = columns
            .split(", ")
            .map(column_name)
            .collect::<Option<Vec<_>>>()?;
        let mut seen = BTreeSet::new();
        if columns.len() != statement.bindings.len()
            || columns
                .iter()
                .any(|column| !seen.insert(column.to_ascii_lowercase()))
            || !values
                .split(", ")
                .eq(std::iter::repeat_n("?", columns.len()))
            || (!returning.is_empty()
                && returning != " returning *"
                && !returning.strip_prefix(" returning ").is_some_and(|fields| {
                    fields.split(", ").all(|field| column_name(field).is_some())
                }))
        {
            return None;
        }
        match &statement.bindings[columns.iter().position(|column| *column == key)?] {
            SqliteCell::Text(value) => Some(Operation::Insert(value)),
            _ => None,
        }
    }
}

enum Operation<'a> {
    Find(&'a str),
    Insert(&'a str),
}

impl<'a> Operation<'a> {
    fn key(&self) -> &'a str {
        match self {
            Self::Find(key) | Self::Insert(key) => key,
        }
    }
}

fn stable_hash(key: &str) -> usize {
    key.bytes().fold(0x811c_9dc5_u32, |hash, byte| {
        (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)
    }) as usize
}

impl SqliteBinding for LogicalTable {
    fn execute(
        &self,
        statement: SqliteStatement,
    ) -> BoxFuture<'_, Result<SqliteResponse, DatabaseError>> {
        Box::pin(SendFuture::new(self.run(statement, false)))
    }

    fn query(
        &self,
        statement: SqliteStatement,
    ) -> BoxFuture<'_, Result<SqliteResponse, DatabaseError>> {
        Box::pin(SendFuture::new(self.run(statement, true)))
    }

    fn batch(&self, _statements: Vec<SqliteStatement>) -> BoxFuture<'_, Result<(), DatabaseError>> {
        Box::pin(async {
            Err(binding_error(
                "Batches are unsupported on a sharded D1 table",
            ))
        })
    }
}

fn column_name(name: &str) -> Option<&str> {
    let name = name.strip_prefix('`')?.strip_suffix('`')?;
    identifier(name).then_some(name)
}

fn identifier(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

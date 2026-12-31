mod buckets;
mod directory;
mod prepared;
mod read;
mod totals;
mod write;

use std::{collections::BTreeSet, rc::Rc, sync::Arc};

use crate::bucket_map;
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
use serde::{Deserialize, Serialize};
use wasm_bindgen::JsValue;
use worker::{
    D1Database, Env, Error,
    send::{SendFuture, SendWrapper},
};

use super::{
    D1Sqlite, binding_error,
    sharded_d1::{ShardMarker, ShardedD1, initialization_guard},
};

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
enum Routing {
    #[serde(rename = "buckets-v1")]
    BucketsV1,
}

#[derive(Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Topology {
    routing: Routing,
    totals: Option<totals::Totals>,
    prepared: Option<prepared::Prepared>,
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
    owners: Arc<Vec<u16>>,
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
        || topology
            .totals
            .as_ref()
            .is_some_and(|totals| !totals.valid(&topology))
        || topology.connection == "d1"
        || !(2..=bucket_map::BUCKETS).contains(&topology.bindings.len())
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

    if topology
        .prepared
        .as_ref()
        .is_some_and(|prepared| !prepared.valid(&topology))
    {
        return Err(Error::RustError("Invalid prepared D1 configuration".into()));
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

            let namespace = format!("buckets-v1:{}", topology.connection);
            let directory = Directory::new(directory, namespace);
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
                        owners: Arc::new(bucket_map::owners(
                            layout.initial_shards,
                            layout.shards.len(),
                        )),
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
            let initial_shards = layout.initial_shards;
            let owners = Arc::clone(&active.owners);
            drop(cached);
            app.resolve::<DatabaseManager>().await?.add_sqlite_binding(
                &topology.connection,
                ConnectionConfig::new(format!("d1://{}", topology.connection)),
                LogicalTable {
                    topology: topology.clone(),
                    shards,
                    directory,
                    initial_shards,
                    owners,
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

    if let Some(prepared) = &topology.prepared {
        return Ok(prepared
            .open(directory, topology, &databases[0], &catalog)
            .await?);
    }

    let owner = directory
        .bootstrap(databases)
        .await
        .map_err(binding_error)?;
    let manager = DatabaseManager::new(&app.config().database, &app.config().app.base_path);

    let published = directory.load(topology).await.map_err(binding_error)?;
    let fresh = published.is_none();
    let mut layout = published.unwrap_or_else(|| Layout::new(topology));
    for (index, (database, name)) in databases.iter().zip(&topology.bindings).enumerate() {
        if fresh {
            let marker = ShardedD1::initialize_shard(database.database(), name, &owner, None)
                .await
                .map_err(binding_error)?;
            if marker.partition_key.is_some() {
                return Err(binding_error("D1 shard already belongs to a partition").into());
            }
            buckets::initialize(database.database(), layout.initial_shards).await?;
            layout.shards.push(marker);
        } else {
            buckets::validate_published(
                database.database(),
                &layout.shards[index],
                &owner,
                layout.initial_shards,
                databases.len(),
            )
            .await?;
        }
    }

    let first = databases[0].database();
    layout
        .check_history(first, fresh)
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
        if let Some(totals) = &topology.totals
            && totals.install
        {
            totals
                .provision(database.database(), topology)
                .await
                .map_err(binding_error)?;
        }
        validated_schema(database.database(), topology)
            .await
            .map_err(binding_error)?;
        if fresh {
            buckets::require_empty(database.database(), &topology.table).await?;
        }
    }

    if fresh {
        layout.record(first).await.map_err(binding_error)?;
        directory
            .publish(topology, &layout)
            .await
            .map_err(binding_error)?;
    }
    Ok(layout)
}

// Routing hashes the exact text bytes. SQLite must enforce the same equality.
fn schema_sql(topology: &Topology, totals: Option<&totals::Totals>) -> String {
    let definition = match totals {
        Some(config) => config.schema(topology),
        None => "SELECT max(sql) AS sql FROM sqlite_schema
                 WHERE tbl_name = ?1 COLLATE NOCASE AND type IN ('table', 'trigger')
                 HAVING count(*) = 1 AND max(type) = 'table'"
            .into(),
    };
    let extra = topology
        .prepared
        .as_ref()
        .map(|manifest| manifest.schema_guard(topology.bindings.len()))
        .unwrap_or_default();
    format!(
        "SELECT tbl.sql AS definition FROM ({definition}) AS tbl
             JOIN pragma_table_info(?1) AS column_info
             JOIN pragma_index_list(?1) AS idx ON idx.origin = 'pk'
             JOIN pragma_index_xinfo(idx.name) AS part ON part.cid = column_info.cid
             WHERE column_info.pk = 1 AND column_info.name = ?2
               AND upper(column_info.type) IN ('TEXT', 'VARCHAR') AND part.coll = 'BINARY'
               AND NOT EXISTS (SELECT 1 FROM pragma_table_info(?1) WHERE pk > 1){extra}"
    )
}

async fn validated_schema(database: &D1Database, topology: &Topology) -> worker::Result<String> {
    let schema = database
        .prepare(schema_sql(topology, topology.totals.as_ref()))
        .bind(&[topology.table.as_str().into(), topology.key.as_str().into()])?
        .first::<String>(Some("definition"))
        .await?;
    schema.ok_or_else(|| {
        let message = if topology.totals.is_some() {
            "Invalid D1 totals, triggers or BINARY text primary key"
        } else {
            "Sharded D1 requires a trigger-free table with a single text primary key using BINARY collation"
        };
        Error::RustError(message.into())
    })
}

struct Shard {
    query: D1Sqlite,
    identity: ShardMarker,
}

struct LogicalTable {
    topology: Topology,
    shards: Vec<Shard>,
    directory: Directory,
    initial_shards: usize,
    owners: Arc<Vec<u16>>,
}

impl LogicalTable {
    async fn run(
        &self,
        mut statement: SqliteStatement,
        returns_rows: bool,
    ) -> Result<SqliteResponse, DatabaseError> {
        if !returns_rows
            && (statement.sql.starts_with("update ") || statement.sql.starts_with("delete "))
        {
            return self.write(statement).await;
        }

        let Some(operation) = self.operation(&statement) else {
            if returns_rows && let Some(scan) = read::model_scan(&self.topology, statement) {
                return self.scan(&scan).await;
            }
            return Err(binding_error(
                "Sharded D1 supports single-row inserts with an explicit text key, primary-key lookups, updates and deletes, filtered or ordered reads and counts",
            ));
        };
        let key = match operation {
            Operation::Find(key) | Operation::Insert(key) => key,
        };
        let shard = self.bucket_target(key).await?;
        let inserting = matches!(operation, Operation::Insert(_));
        if inserting {
            // Override schema-level REPLACE policies, including on concurrent retries.
            statement.sql = statement
                .sql
                .replacen("insert into ", "insert or abort into ", 1);
            Self::fence_insert(&mut statement, &self.generation_guard())?;
        } else {
            // The column can default to NOCASE even with a BINARY key index.
            statement.sql = statement.sql.replacen(" = ?", " COLLATE BINARY = ?", 1);
        }

        let result = if returns_rows {
            shard.query.query(statement).await?
        } else {
            self.execute_change(shard, statement).await?
        };
        if inserting && result.rows_affected != 1 {
            return Err(binding_error("D1 bucket insert was fenced"));
        }
        if !inserting {
            self.check_generation(shard).await?;
        }
        Ok(result)
    }

    async fn execute_change(
        &self,
        shard: &Shard,
        mut statement: SqliteStatement,
    ) -> Result<SqliteResponse, DatabaseError> {
        if self.topology.totals.is_none() {
            return shard.query.execute(statement).await;
        }
        // D1 changes includes trigger writes. RETURNING counts only the
        // physical rows matched by the original single-key statement.
        statement.sql.push_str(" returning 1");
        let result = shard.query.query(statement).await?;
        Ok(SqliteResponse {
            rows_affected: result.rows_affected,
            ..Default::default()
        })
    }

    // A warm isolate can predate an expansion. A restored directory can
    // also lag the layout recorded on the first shard (or vice versa).
    async fn verify_layout(&self) -> Result<(), DatabaseError> {
        let recorded = Layout::recorded(self.shards[0].query.database())
            .await
            .map_err(binding_error)?;
        self.verify_publication(recorded).await
    }

    async fn verify_publication(&self, recorded: Option<Layout>) -> Result<(), DatabaseError> {
        let published = self
            .directory
            .load(&self.topology)
            .await
            .map_err(binding_error)?;
        let Some(live) = published else {
            return Err(binding_error("No published D1 layout for this model"));
        };
        let identities = self.shards.iter().map(|shard| &shard.identity);
        if live.initial_shards != self.initial_shards || recorded.as_ref() != Some(&live) {
            return Err(binding_error("D1 bucket history changed"));
        }
        self.check_generation(&self.shards[0]).await?;
        if !live.shards.iter().eq(identities) {
            return Err(binding_error(
                "This query requires the complete published D1 layout",
            ));
        }
        Ok(())
    }

    async fn verified_owner(&self, shard: &Shard) -> Result<String, DatabaseError> {
        let guard = self.generation_guard();
        shard.query.database()
            .prepare(format!(
                "SELECT owner FROM _laravel_d1_identity JOIN _laravel_d1_owner USING (singleton)
                 WHERE singleton = 1 AND binding = ?1 AND identity = ?2 AND partition_key IS NULL AND {guard}"
            ))
            .bind(&[
                shard.identity.binding.as_str().into(),
                shard.identity.identity.as_str().into(),
            ])
            .map_err(binding_error)?
            .first(Some("owner"))
            .await
            .map_err(binding_error)?
            .ok_or_else(|| binding_error("D1 shard identity does not match the logical layout"))
    }

    async fn validate_owners(&self) -> Result<(), DatabaseError> {
        let (first, rest) = self
            .shards
            .split_first()
            .ok_or_else(|| binding_error("No D1 shards available"))?;
        self.verify_layout().await?;

        let owner = self.verified_owner(first).await?;
        self.directory
            .verify_owner(&owner)
            .await
            .map_err(binding_error)?;
        for shard in rest {
            if self.verified_owner(shard).await? != owner {
                return Err(binding_error("D1 shards have different owners"));
            }
        }
        Ok(())
    }

    async fn validate_shards(&self) -> Result<String, DatabaseError> {
        self.validate_owners().await?;
        let schema = validated_schema(self.shards[0].query.database(), &self.topology)
            .await
            .map_err(binding_error)?;
        self.validate_definitions(&schema).await?;
        Ok(schema)
    }

    async fn validate_definitions(&self, schema: &str) -> Result<(), DatabaseError> {
        for shard in &self.shards[1..] {
            let definition = validated_schema(shard.query.database(), &self.topology)
                .await
                .map_err(binding_error)?;
            if definition != schema {
                return Err(binding_error("D1 shard table definitions differ"));
            }
        }
        Ok(())
    }

    async fn scan(&self, scan: &read::Scan) -> Result<SqliteResponse, DatabaseError> {
        let mut result = scan.read(self).await?;

        // Do not return an obsolete prefix if another deployment expanded during the read.
        self.verify_layout().await?;
        result.rows_affected = result.rows.len() as u64;
        Ok(result)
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

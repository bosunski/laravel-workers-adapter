use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use worker::{D1Database, Error, send::SendWrapper};

use super::super::{D1Sqlite, ShardedD1Error};
use super::{ShardMarker, ShardedD1, Topology};

#[derive(Deserialize, Serialize)]
pub(super) struct Layout {
    pub(super) initial_shards: usize,
    #[serde(default)]
    pub(super) published_sizes: BTreeSet<usize>,
    pub(super) shards: Vec<ShardMarker>,
}

impl Layout {
    fn decode(stored: &str) -> worker::Result<Self> {
        let value = js_sys::JSON::parse(stored)?;
        if js_sys::Array::is_array(&value) {
            let shards: Vec<ShardMarker> = serde_wasm_bindgen::from_value(value)?;
            return Ok(Self {
                initial_shards: shards.len(),
                published_sizes: BTreeSet::from([shards.len()]),
                shards,
            });
        }
        let mut layout: Self = serde_wasm_bindgen::from_value(value)?;
        // Older directories did not track skipped sizes. Preserve all possible
        // destinations for those deployments.
        if layout.published_sizes.is_empty() {
            layout.published_sizes = (layout.initial_shards..=layout.shards.len()).collect();
        }
        if layout.published_sizes.first() != Some(&layout.initial_shards)
            || layout.published_sizes.last() != Some(&layout.shards.len())
            || layout.initial_shards < 2
        {
            return Err(Error::RustError("Invalid D1 shard count history".into()));
        }
        Ok(layout)
    }

    // A directory-only restore must not replace an appended database under
    // the same binding. Compare the shared prefix before publishing any change.
    pub(super) async fn check_history(&mut self, first: &D1Database) -> worker::Result<()> {
        self.published_sizes.insert(self.shards.len());
        first
            .prepare(
                "CREATE TABLE IF NOT EXISTS _laravel_d1_layout (
                    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                    shard_count INTEGER NOT NULL,
                    layout TEXT NOT NULL
                )",
            )
            .run()
            .await?;
        let stored = first
            .prepare("SELECT layout FROM _laravel_d1_layout WHERE singleton = 1")
            .first::<String>(Some("layout"))
            .await?;
        let Some(stored) = stored else {
            return Ok(());
        };

        let previous = Self::decode(&stored)?;
        if previous.initial_shards != self.initial_shards
            || previous
                .shards
                .iter()
                .zip(&self.shards)
                .any(|(old, new)| old.binding != new.binding || old.identity != new.identity)
        {
            return Err(Error::RustError(
                "The directory conflicts with the recorded D1 shard layout".into(),
            ));
        }
        // The directory may have been restored to an earlier expansion.
        if previous.shards.len() <= self.shards.len() {
            self.published_sizes.extend(previous.published_sizes);
        }
        Ok(())
    }

    pub(super) async fn record(&self, first: &D1Database) -> worker::Result<()> {
        first
            .prepare(
                "INSERT INTO _laravel_d1_layout (singleton, shard_count, layout) VALUES (1, ?1, ?2)
                 ON CONFLICT(singleton) DO UPDATE SET
                     shard_count = excluded.shard_count, layout = excluded.layout
                 WHERE excluded.shard_count > shard_count",
            )
            .bind(&[(self.shards.len() as u32).into(), self.encode()?.into()])?
            .run()
            .await?;
        Ok(())
    }

    fn encode(&self) -> worker::Result<js_sys::JsString> {
        Ok(js_sys::JSON::stringify(&serde_wasm_bindgen::to_value(
            self,
        )?)?)
    }

    pub(super) fn check(&self, bindings: &[String]) -> worker::Result<()> {
        if self.initial_shards < 2
            || self.initial_shards > self.shards.len()
            || self.initial_shards > bindings.len()
            || self
                .shards
                .iter()
                .zip(bindings)
                .any(|(shard, name)| shard.binding != *name)
        {
            return Err(Error::RustError(
                "D1 shards must keep their original binding order. Add databases at the end of the list."
                    .into(),
            ));
        }
        Ok(())
    }
}

pub(super) struct Directory {
    database: SendWrapper<D1Database>,
    connection: String,
}

impl Directory {
    pub(super) fn new(database: D1Database, connection: String) -> Self {
        Self {
            database: SendWrapper::new(database),
            connection,
        }
    }

    pub(super) async fn bootstrap(
        &self,
        databases: &[D1Sqlite],
        topology: &Topology,
    ) -> worker::Result<String> {
        ShardedD1::check_unowned(&self.database).await?;
        // A mistaken directory may be the next empty shard. Verify the existing
        // claim before creating any metadata that would prevent a corrected retry.
        let owner = self.owner(databases, topology).await?;
        self.database
            .batch(vec![
                self.database.prepare(
                    "CREATE TABLE IF NOT EXISTS _laravel_d1_table_topologies (
                        connection TEXT PRIMARY KEY NOT NULL,
                        table_name TEXT NOT NULL,
                        key_column TEXT NOT NULL,
                        shards TEXT NOT NULL
                    )",
                ),
                self.database.prepare(
                    "CREATE TABLE IF NOT EXISTS _laravel_d1_record_placements (
                        connection TEXT NOT NULL,
                        record_key TEXT NOT NULL,
                        binding TEXT NOT NULL,
                        PRIMARY KEY (connection, record_key)
                    ) WITHOUT ROWID",
                ),
            ])
            .await?;
        Ok(owner)
    }

    async fn owner(&self, databases: &[D1Sqlite], topology: &Topology) -> worker::Result<String> {
        let first = databases[0].database();
        let scope = format!("table:{}", self.connection);
        let marker = first.prepare(
            "SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = '_laravel_d1_owner'",
        ).first::<u32>(Some("present")).await?;
        if marker.is_some()
            && let Some(claim) = first
                .prepare("SELECT owner FROM _laravel_d1_owner WHERE singleton = 1")
                .first::<String>(Some("owner"))
                .await?
        {
            // Earlier directories scoped tokens to the table or table and key.
            return self
                .database
                .prepare(
                    "SELECT owner FROM _laravel_d1_owners
                 WHERE owner = ?1 AND (scope = ?2 OR scope GLOB ?2 || ':*')",
                )
                .bind(&[claim.into(), scope.into()])?
                .first(Some("owner"))
                .await?
                .ok_or_else(|| ShardedD1Error::IdentityMismatch.into());
        }

        // Fixed layouts predate owner tokens. Only their published directory
        // can establish ownership of an already identified first shard.
        if let Some(shard) = ShardedD1::marker(first).await? {
            let (_, layout) = self
                .load(topology)
                .await?
                .ok_or(ShardedD1Error::IdentityMismatch)?;
            if layout
                .shards
                .first()
                .is_none_or(|entry| entry.identity != shard.identity)
            {
                return Err(ShardedD1Error::IdentityMismatch.into());
            }
        } else {
            self.check_fresh_directory(databases).await?;
        }
        Ok(ShardedD1::directory_owner(&self.database, &scope).await?)
    }

    // Before the first claim there is no owner to compare. D1 exposes no
    // physical database ID, and two bindings can wrap the same empty database.
    // Use a unique table so concurrent initializers never remove each other's probe.
    async fn check_fresh_directory(&self, databases: &[D1Sqlite]) -> worker::Result<()> {
        let probe = format!("_laravel_d1_probe_{:x}", js_sys::Math::random().to_bits());
        self.database
            .prepare(format!("CREATE TABLE {probe} (id INTEGER)"))
            .run()
            .await?;
        let check = async {
            for database in databases {
                let found = database
                    .database()
                    .prepare("SELECT 1 AS present FROM sqlite_schema WHERE name = ?1")
                    .bind(&[probe.as_str().into()])?
                    .first::<u32>(Some("present"))
                    .await?;
                if found.is_some() {
                    return Err(ShardedD1Error::IdentityMismatch.into());
                }
            }
            Ok(())
        }
        .await;
        self.database
            .prepare(format!("DROP TABLE {probe}"))
            .run()
            .await?;
        check
    }

    pub(super) async fn load(
        &self,
        topology: &Topology,
    ) -> worker::Result<Option<(String, Layout)>> {
        #[derive(Deserialize)]
        struct Entry {
            table_name: String,
            key_column: String,
            shards: String,
        }

        let entry = self
            .database
            .prepare(
                "SELECT table_name, key_column, shards FROM _laravel_d1_table_topologies
                 WHERE connection = ?1",
            )
            .bind(&[self.connection.as_str().into()])?
            .first::<Entry>(None)
            .await?;
        let Some(entry) = entry else {
            return Ok(None);
        };
        if entry.table_name != topology.table || entry.key_column != topology.key {
            return Err(Error::RustError(
                "The logical D1 table or key changed".into(),
            ));
        }
        let layout = Layout::decode(&entry.shards)?;
        layout.check(&topology.bindings)?;
        Ok(Some((entry.shards, layout)))
    }

    pub(super) async fn publish(
        &self,
        topology: &Topology,
        previous: Option<&str>,
        layout: &Layout,
    ) -> worker::Result<bool> {
        let payload = layout.encode()?;
        let result = if let Some(previous) = previous {
            self.database
                .prepare(
                    "UPDATE _laravel_d1_table_topologies SET shards = ?1
                     WHERE connection = ?2 AND shards = ?3",
                )
                .bind(&[
                    payload.into(),
                    self.connection.as_str().into(),
                    previous.into(),
                ])?
                .run()
                .await?
        } else {
            self.database
                .prepare(
                    "INSERT INTO _laravel_d1_table_topologies (connection, table_name, key_column, shards)
                     VALUES (?1, ?2, ?3, ?4) ON CONFLICT(connection) DO NOTHING",
                )
                .bind(&[
                    self.connection.as_str().into(),
                    topology.table.as_str().into(),
                    topology.key.as_str().into(),
                    payload.into(),
                ])?
                .run()
                .await?
        };
        Ok(result.meta()?.and_then(|meta| meta.changes) == Some(1))
    }

    pub(super) async fn lookup(&self, key: &str) -> worker::Result<Option<String>> {
        self.database
            .prepare(
                "SELECT binding FROM _laravel_d1_record_placements
                 WHERE connection = ?1 AND record_key = ?2",
            )
            .bind(&[self.connection.as_str().into(), key.into()])?
            .first(Some("binding"))
            .await
    }

    pub(super) async fn reserve(&self, key: &str, binding: &str) -> worker::Result<String> {
        // Competing deployments must agree on one destination before either writes a physical row.
        let result = self.database
            .prepare(
                "INSERT INTO _laravel_d1_record_placements (connection, record_key, binding)
                 VALUES (?1, ?2, ?3) ON CONFLICT(connection, record_key) DO NOTHING RETURNING binding",
            )
            .bind(&[self.connection.as_str().into(), key.into(), binding.into()])?
            .first::<String>(Some("binding"))
            .await?;
        match result {
            Some(binding) => Ok(binding),
            None => self.lookup(key).await?.ok_or_else(|| {
                Error::RustError("The reserved D1 record placement disappeared".into())
            }),
        }
    }
}

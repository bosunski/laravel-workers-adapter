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

    pub(super) async fn recorded(first: &D1Database) -> worker::Result<Option<Self>> {
        #[derive(Deserialize)]
        struct Record {
            shard_count: usize,
            layout: String,
        }

        let record = first
            .prepare("SELECT shard_count, layout FROM _laravel_d1_layout WHERE singleton = 1")
            .first::<Record>(None)
            .await?;
        let Some(record) = record else {
            return Ok(None);
        };

        Self::from_record(&record.layout, record.shard_count).map(Some)
    }

    pub(super) fn from_record(stored: &str, count: usize) -> worker::Result<Self> {
        let layout = Self::decode(stored)?;
        if count != layout.shards.len() {
            return Err(Error::RustError("Invalid recorded D1 shard count".into()));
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
        let Some(previous) = Self::recorded(first).await? else {
            return Ok(());
        };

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

    pub(super) async fn check_unowned(&self) -> worker::Result<()> {
        ShardedD1::check_unowned(&self.database).await?;
        Ok(())
    }

    pub(super) async fn bootstrap(
        &self,
        databases: &[D1Sqlite],
        topology: &Topology,
    ) -> worker::Result<String> {
        self.check_unowned().await?;
        // A mistaken directory may be the next empty shard. Verify the existing
        // claim before creating any metadata that would prevent a corrected retry.
        let owner = self.owner(databases, topology).await?;
        self.database
            .batch(vec![
                self.database.prepare(
                    "CREATE TABLE IF NOT EXISTS _laravel_d1_verification (
                        connection TEXT PRIMARY KEY NOT NULL, generation TEXT NOT NULL, layout TEXT NOT NULL,
                        owner TEXT NOT NULL, definition TEXT NOT NULL, phase TEXT NOT NULL, shard INTEGER NOT NULL,
                        cursor TEXT, revision INTEGER NOT NULL
                    )",
                ),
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
            return self.verify_owner(&claim).await;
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
            ShardedD1::check_fresh_directory(
                &self.database,
                databases.iter().map(D1Sqlite::database),
            )
            .await?;
        }
        Ok(ShardedD1::directory_owner(&self.database, &scope).await?)
    }

    pub(super) async fn verify_owner(&self, claim: &str) -> worker::Result<String> {
        // Earlier directories scoped tokens to the table or table and key.
        let scope = format!("table:{}", self.connection);
        self.database
            .prepare(
                "SELECT owner FROM _laravel_d1_owners
                 WHERE owner = ?1 AND (scope = ?2 OR scope GLOB ?2 || ':*')",
            )
            .bind(&[claim.into(), scope.into()])?
            .first(Some("owner"))
            .await?
            .ok_or_else(|| ShardedD1Error::IdentityMismatch.into())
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

        let query = "SELECT table_name, key_column, shards FROM _laravel_d1_table_topologies
                 WHERE connection = ?1";
        let params = vec![self.connection.as_str().into()];
        #[cfg(feature = "d1-bucket-move-fixture")]
        let (query, params) = if let Some(prepared) = &topology.prepared {
            let sql = format!(
                "{query} AND EXISTS (
                    SELECT 1 FROM _laravel_d1_prepared
                    JOIN _laravel_d1_owners USING (owner)
                    WHERE scope = 'table:' || ?1 AND revision = ?2 AND owner = ?3
                      AND definition = ?4 AND ledger = ?5 AND layout = shards
                )"
            );
            let mut values = params;
            values.extend([
                wasm_bindgen::JsValue::from_str(&prepared.revision),
                prepared.owner.as_str().into(),
                prepared.definition.as_str().into(),
                prepared.ledger.as_str().into(),
            ]);
            (sql, values)
        } else {
            (query.to_owned(), params)
        };
        let entry = self
            .database
            .prepare(query)
            .bind(&params)?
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

#[derive(Deserialize)]
pub(super) struct Verification {
    generation: String,
    layout: String,
    pub(super) owner: String,
    pub(super) definition: String,
    phase: String,
}

fn needs_verification() -> Error {
    Error::RustError("D1 placements require offline verification".into())
}

impl Verification {
    pub(super) async fn witness(
        &self,
        first: &D1Database,
        key: &str,
    ) -> worker::Result<Option<String>> {
        #[derive(Deserialize)]
        struct Witness {
            binding: String,
            generation: String,
        }

        let row = first
            .prepare("SELECT binding, generation FROM _laravel_d1_witnesses WHERE record_key = ?1")
            .bind(&[key.into()])?
            .first::<Witness>(None)
            .await?;
        match row {
            Some(witness) if witness.generation == self.generation => Ok(Some(witness.binding)),
            Some(_) => Err(needs_verification()),
            None => Ok(None),
        }
    }
}

impl Directory {
    pub(super) async fn verification(
        &self,
        first: &D1Database,
    ) -> worker::Result<Option<Verification>> {
        let state = self
            .database
            .prepare(
                "SELECT generation, layout, owner, definition, phase FROM _laravel_d1_verification
                 WHERE connection = ?1",
            )
            .bind(&[self.connection.as_str().into()])?
            .first::<Verification>(None)
            .await?;
        let Some(state) = state else {
            // A directory restored to before verification must not silently
            // resume legacy writes against a sealed first shard.
            let sealed = first
                .prepare("SELECT 1 AS sealed FROM sqlite_schema WHERE name = '_laravel_d1_placement_seal'")
                .first::<u32>(Some("sealed"))
                .await?;
            if sealed.is_some() {
                return Err(needs_verification());
            }
            return Ok(None);
        };
        if state.phase != "ready" {
            return Err(needs_verification());
        }
        let ready = first
            .prepare(
                "SELECT 1 AS ready FROM _laravel_d1_placement_seal AS seal
                 JOIN _laravel_d1_layout AS history USING (singleton)
                 WHERE singleton = 1 AND seal.ready = 1 AND seal.generation = ?1
                   AND seal.layout = ?2 AND history.layout = seal.layout AND seal.checkpoint = seal.generation",
            )
            .bind(&[
                state.generation.as_str().into(),
                state.layout.as_str().into(),
            ])?
            .first::<u32>(Some("ready"))
            .await?;
        ready.ok_or_else(needs_verification)?;
        Ok(Some(state))
    }

    pub(super) async fn claim(
        &self,
        first: &D1Database,
        state: &Verification,
        key: &str,
        proposed: &str,
    ) -> worker::Result<String> {
        // Never recreate a lost placement from the current hash. The witness
        // survives an independent rollback of the directory, even within an epoch.
        let witness = state.witness(first, key).await?;
        let binding = witness.as_deref().unwrap_or(proposed);
        let claimed = self
            .database
            .prepare(
                "INSERT INTO _laravel_d1_record_placements (connection, record_key, binding)
                 SELECT v.connection, ?2, ?3 FROM _laravel_d1_verification AS v
                 JOIN _laravel_d1_table_topologies AS t USING (connection)
                 WHERE v.connection = ?1 AND v.generation = ?4 AND v.phase = 'ready'
                   AND v.layout = t.shards AND (?5 OR EXISTS (
                       SELECT 1 FROM _laravel_d1_record_placements
                       WHERE connection = ?1 AND record_key = ?2 AND binding = ?3))
                 ON CONFLICT(connection, record_key) DO UPDATE SET binding = excluded.binding
                 WHERE binding = excluded.binding RETURNING binding",
            )
            .bind(&[
                self.connection.as_str().into(),
                key.into(),
                binding.into(),
                state.generation.as_str().into(),
                i32::from(witness.is_none()).into(),
            ])?
            .first::<String>(Some("binding"))
            .await?
            .ok_or_else(needs_verification)?;

        // Retries can finish a directory-only reservation. The physical insert
        // cannot run until both stores agree on the key and generation.
        first.prepare(
            "INSERT INTO _laravel_d1_witnesses (record_key, binding, generation)
             SELECT ?1, ?2, generation FROM _laravel_d1_placement_seal
             WHERE singleton = 1 AND generation = ?3 AND ready = 1
             ON CONFLICT(record_key) DO UPDATE SET binding = excluded.binding
             WHERE binding = excluded.binding AND generation = excluded.generation RETURNING binding"
        )
        .bind(&[
            key.into(),
            claimed.as_str().into(),
            state.generation.as_str().into(),
        ])?
        .first::<String>(Some("binding"))
        .await?
        .ok_or_else(needs_verification)?;
        Ok(claimed)
    }
}

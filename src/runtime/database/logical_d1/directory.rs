use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use worker::{D1Database, Error, send::SendWrapper};

use super::super::{D1Sqlite, ShardedD1Error};
use super::{Routing, ShardMarker, ShardedD1, Topology};

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Layout {
    pub(super) initial_shards: usize,
    format: Routing,
    published_sizes: Vec<usize>,
    pub(super) shards: Vec<ShardMarker>,
}

impl Layout {
    pub(super) fn new(topology: &Topology) -> Self {
        let initial_shards = topology.bindings.len();
        Self {
            format: topology.routing,
            initial_shards,
            published_sizes: vec![initial_shards],
            shards: Vec::new(),
        }
    }

    fn decode(stored: &str) -> worker::Result<Self> {
        // serde-wasm-bindgen's struct visitor only asks JS for known fields.
        // Parse the stored bytes strictly, including future routing fields.
        let layout: Self = serde_json::from_str(stored)
            .map_err(|_| Error::RustError("Unsupported D1 bucket format".into()))?;
        let count = layout.shards.len();
        if !(2..=crate::bucket_map::BUCKETS).contains(&count)
            || !(2..=count).contains(&layout.initial_shards)
            || !layout
                .published_sizes
                .iter()
                .copied()
                .eq(layout.initial_shards..=count)
            || layout
                .shards
                .iter()
                .any(|marker| marker.partition_key.is_some() || marker.identity.is_empty())
            || layout
                .shards
                .iter()
                .map(|marker| &marker.identity)
                .collect::<BTreeSet<_>>()
                .len()
                != count
        {
            return Err(Error::RustError("Invalid D1 bucket history".into()));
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

    pub(super) async fn check_history(
        &self,
        first: &D1Database,
        fresh: bool,
    ) -> worker::Result<()> {
        if fresh {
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
        }
        match Self::recorded(first).await? {
            None if fresh => Ok(()),
            Some(previous) if previous == *self => Ok(()),
            _ => Err(Error::RustError(
                "The directory conflicts with the recorded D1 shard layout".into(),
            )),
        }
    }

    pub(super) async fn record(&self, first: &D1Database) -> worker::Result<()> {
        first
            .prepare(
                "INSERT INTO _laravel_d1_layout (singleton, shard_count, layout) VALUES (1, ?1, ?2)
                 ON CONFLICT(singleton) DO NOTHING",
            )
            .bind(&[(self.shards.len() as u32).into(), self.encode()?.into()])?
            .run()
            .await?;
        self.check_history(first, false).await
    }

    fn encode(&self) -> worker::Result<js_sys::JsString> {
        Ok(js_sys::JSON::stringify(&serde_wasm_bindgen::to_value(
            self,
        )?)?)
    }

    pub(super) fn check(&self, bindings: &[String]) -> worker::Result<()> {
        if self.shards.len() != bindings.len()
            || self
                .shards
                .iter()
                .zip(bindings)
                .any(|(shard, name)| shard.binding != *name)
        {
            return Err(Error::RustError(
                "Use the exact published D1 bucket bindings in order.".into(),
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

    pub(super) async fn bootstrap(&self, databases: &[D1Sqlite]) -> worker::Result<String> {
        self.check_unowned().await?;
        // A mistaken directory may be the next empty shard. Verify the existing
        // claim before creating any metadata that would prevent a corrected retry.
        let owner = self.owner(databases).await?;
        self.database
            .prepare(
                "CREATE TABLE IF NOT EXISTS _laravel_d1_table_topologies (
                        connection TEXT PRIMARY KEY NOT NULL,
                        table_name TEXT NOT NULL,
                        key_column TEXT NOT NULL,
                        shards TEXT NOT NULL
                    )",
            )
            .run()
            .await?;
        Ok(owner)
    }

    async fn owner(&self, databases: &[D1Sqlite]) -> worker::Result<String> {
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

        if ShardedD1::marker(first).await?.is_some() {
            return Err(ShardedD1Error::IdentityMismatch.into());
        }
        ShardedD1::check_fresh_directory(&self.database, databases.iter().map(D1Sqlite::database))
            .await?;
        Ok(ShardedD1::directory_owner(&self.database, &scope).await?)
    }

    pub(super) async fn verify_owner(&self, claim: &str) -> worker::Result<String> {
        let scope = format!("table:{}", self.connection);
        self.database
            .prepare(
                "SELECT owner FROM _laravel_d1_owners
                 WHERE owner = ?1 AND scope = ?2",
            )
            .bind(&[claim.into(), scope.into()])?
            .first(Some("owner"))
            .await?
            .ok_or_else(|| ShardedD1Error::IdentityMismatch.into())
    }

    pub(super) async fn load(&self, topology: &Topology) -> worker::Result<Option<Layout>> {
        #[derive(Deserialize)]
        struct Entry {
            table_name: String,
            key_column: String,
            shards: String,
        }

        let query = "SELECT table_name, key_column, shards FROM _laravel_d1_table_topologies
                 WHERE connection = ?1";
        let params = vec![self.connection.as_str().into()];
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
        Ok(Some(layout))
    }

    pub(super) async fn publish(&self, topology: &Topology, layout: &Layout) -> worker::Result<()> {
        let payload = layout.encode()?;
        let insert =
            "INSERT INTO _laravel_d1_table_topologies (connection, table_name, key_column, shards)
                      VALUES (?1, ?2, ?3, ?4) ON CONFLICT(connection) DO NOTHING";
        self.database
            .prepare(insert)
            .bind(&[
                self.connection.as_str().into(),
                topology.table.as_str().into(),
                topology.key.as_str().into(),
                payload.into(),
            ])?
            .run()
            .await?;
        if self.load(topology).await?.as_ref() != Some(layout) {
            return Err(Error::RustError("Conflicting D1 bucket publication".into()));
        }
        Ok(())
    }
}

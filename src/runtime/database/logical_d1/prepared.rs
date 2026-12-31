// The local operator publishes a new immutable revision only after normal
// Laravel boot and an audit of every binding. No request can publish one.
use fixture_database::db::migrations::MigrationsInternals;
use serde::Deserialize;

use super::{
    D1Sqlite, DatabaseError, Directory, Layout, Migrations, Routing, Topology, binding_error,
    buckets, identifier, validated_schema,
};

#[derive(Clone, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Prepared {
    pub(super) revision: String,
    pub(super) owner: String,
    pub(super) definition: String,
    pub(super) ledger: String,
}

impl Prepared {
    pub(super) fn valid(&self, topology: &Topology) -> bool {
        topology.routing == Routing::BucketsV1
            && topology
                .totals
                .as_ref()
                .is_none_or(|totals| !totals.install)
            && identifier(&self.revision)
            && self.revision.len() == 32
            && !self.definition.contains('\0')
            && !self.ledger.contains('\0')
            && self.definition.len() + self.ledger.len() <= 4096
    }

    pub(super) fn schema_guard(&self, count: usize) -> String {
        // Embedded in existing guarded reads, without consuming additional
        // bind positions. Reject NULs and bound the manifest before quoting.
        format!(
            " AND tbl.sql = '{}' AND
               (SELECT json_group_array(json_array(migration, batch, id))
                FROM (SELECT migration, batch, id FROM migrations ORDER BY migration)) = '{}'
              AND EXISTS (SELECT 1 FROM _laravel_d1_buckets WHERE singleton = 1 AND generation = {count})",
            self.definition.replace('\'', "''"), self.ledger.replace('\'', "''")
        )
    }

    pub(super) async fn open(
        &self,
        directory: &Directory,
        topology: &Topology,
        first: &D1Sqlite,
        catalog: &Migrations,
    ) -> Result<Layout, DatabaseError> {
        // Migrator::migrate invokes user code to plan pending steps. Inspect
        // the pinned framework's catalog before allowing any prepared traffic.
        catalog.validate().map_err(binding_error)?;
        let ledger: Vec<(String, i64, i64)> = serde_wasm_bindgen::from_value(
            js_sys::JSON::parse(&self.ledger)
                .map_err(|_| binding_error("Invalid migration ledger"))?,
        )
        .map_err(binding_error)?;
        if !catalog
            .by_name()
            .keys()
            .copied()
            .eq(ledger.iter().map(|row| row.0.as_str()))
        {
            return Err(binding_error("Prepared D1 migration catalog changed"));
        }

        directory.check_unowned().await.map_err(binding_error)?;
        let (_, layout) = directory
            .load(topology)
            .await
            .map_err(binding_error)?
            .ok_or_else(|| binding_error("Missing prepared D1 layout"))?;
        let count = topology.bindings.len();
        buckets::check_layout(&layout, count)?;
        let recorded = Layout::recorded(first.database())
            .await
            .map_err(binding_error)?
            .ok_or_else(|| binding_error("Missing prepared D1 history"))?;
        if recorded.shards != layout.shards || recorded.published_sizes != layout.published_sizes {
            return Err(binding_error("Prepared D1 history changed"));
        }
        buckets::validate_published(
            first.database(),
            &layout.shards[0],
            0,
            &self.owner,
            layout.initial_shards,
            count,
        )
        .await?;
        validated_schema(first.database(), topology)
            .await
            .map_err(binding_error)?;
        Ok(layout)
    }
}

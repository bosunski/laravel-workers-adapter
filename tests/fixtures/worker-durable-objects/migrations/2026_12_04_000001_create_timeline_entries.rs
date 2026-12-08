use laravel::{Result, db::MigrationPlan};

#[laravel::db::migration(connection = "timeline")]
pub fn migrate(plan: &mut MigrationPlan<'_>) -> Result<()> {
    plan.create("timeline_entries", |table| {
        table.string("id").primary();
    })
}

use laravel::{Result, db::MigrationPlan};

#[laravel::db::migration(connection = "inbox")]
pub fn migrate(plan: &mut MigrationPlan<'_>) -> Result<()> {
    plan.create("read_messages", |table| {
        table.string("id").primary();
    })
}

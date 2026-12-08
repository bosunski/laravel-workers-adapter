use laravel::{Result, db::MigrationPlan};

pub fn migrate(plan: &mut MigrationPlan<'_>) -> Result<()> {
    plan.create("labels", |table| {
        table.string("key").primary();
    })
}

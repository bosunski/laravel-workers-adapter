use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
};

use laravel::{Error, Result, console::Console, container::resolve};
use migration_catalog::{
    config::database::ConnectionConfig,
    db::{DatabaseManager, Migrations, Migrator, migrations::MigrationsInternals},
};
use serde::Deserialize;
use serde_json::{Value, json};

#[path = "../../src/bucket_map.rs"]
mod bucket_map;
#[path = "../../src/bucket_totals.rs"]
mod bucket_totals;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Totals {
    column: String,
    minimum: i32,
    #[serde(default)]
    install: bool,
}

/// Append one database and move its share of buckets while traffic is stopped.
#[laravel::console::command("workers:d1:expand")]
async fn expand(
    #[arg(long)] shards: usize,
    #[arg(long)] offline: bool,
    #[arg(long)] remote: bool,
    #[arg(long)] config: Option<String>,
    #[arg(long)] persist_to: Option<String>,
    console: &mut Console,
) -> Result<()> {
    if !offline {
        return Err(Error::msg(
            "Stop all traffic and pass --offline to expand D1.",
        ));
    }
    run("expand", Some(shards), remote, config, persist_to, console).await
}

/// Check storage compatibility and placement without changing any data.
#[laravel::console::command("workers:d1:upgrade")]
async fn upgrade(
    #[arg(long)] remote: bool,
    #[arg(long)] config: Option<String>,
    #[arg(long)] persist_to: Option<String>,
    console: &mut Console,
) -> Result<()> {
    run("upgrade", None, remote, config, persist_to, console).await
}

/// Audit every shard and publish a prepared startup revision.
#[laravel::console::command("workers:d1:prepare")]
async fn prepare(
    #[arg(long)] retire: bool,
    #[arg(long)] offline: bool,
    #[arg(long)] remote: bool,
    #[arg(long)] config: Option<String>,
    #[arg(long)] persist_to: Option<String>,
    console: &mut Console,
) -> Result<()> {
    if !offline {
        return Err(Error::msg(
            "Stop all traffic and pass --offline to prepare D1.",
        ));
    }
    let action = if retire { "retire" } else { "prepare" };
    run(action, None, remote, config, persist_to, console).await
}

// Run only the named catalog on an isolated database. Compare its final table
// and indexes with D1 before installing this schema on a new, empty binding.
async fn migration_schema(
    connection: &str,
    table: &str,
    catalog: &Migrations,
) -> migration_catalog::Result<Vec<String>> {
    let manager = DatabaseManager::new(&Default::default(), ".");
    let mut config = ConnectionConfig::new("sqlite::memory:");
    config.max_connections = 1;
    manager.add_connection(connection, config);
    let database = manager.connection(connection)?;
    Migrator {
        connection: database.clone(),
        migrations: catalog,
    }
    .migrate(|_| {})
    .await?;

    let rows = database
        .query(
            "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL
            AND name NOT GLOB 'sqlite_*' AND tbl_name <> 'migrations' ORDER BY type DESC, name",
        )
        .select()
        .await?;
    let present = database
        .query(migration_catalog::db::AssertSqlSafe(format!(
            "SELECT 1 FROM `{table}` LIMIT 1"
        )))
        .select()
        .await?;
    if !present.is_empty() {
        return Err(migration_catalog::Error::msg(
            "D1 expansion requires schema-only migrations.",
        ));
    }
    rows.iter().map(|row| row.try_get("sql")).collect()
}

async fn run(
    action: &str,
    shards: Option<usize>,
    remote: bool,
    config: Option<String>,
    persist_to: Option<String>,
    console: &mut Console,
) -> Result<()> {
    let root = &laravel::config().app.base_path;
    let config = root
        .join(config.as_deref().unwrap_or("wrangler.jsonc"))
        .canonicalize()?;
    let state = config
        .parent()
        .expect("absolute config path")
        .join(".wrangler");
    fs::create_dir_all(&state)?;
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(state.join("laravel-d1.lock"))?;
    lock.try_lock()
        .map_err(|_| Error::msg("Another D1 operator is running."))?;

    let local_copy = config.with_extension("local.jsonc");
    let is_local_copy = config.to_string_lossy().ends_with(".local.jsonc");
    if remote && is_local_copy {
        return Err(Error::msg("Use the deployment config for remote D1."));
    }
    let config = if !remote && !is_local_copy && local_copy.is_file() {
        local_copy
    } else {
        config
    };
    let source = fs::read_to_string(&config)?;
    let document: Value = serde_json_lenient::from_str(&source)?;
    let topology = &document["vars"]["D1_TABLE_SHARDS"];
    let Some(connection) = topology["connection"].as_str() else {
        return Err(Error::msg("Expected vars.D1_TABLE_SHARDS.connection."));
    };
    let Some(table) = topology["table"].as_str() else {
        return Err(Error::msg("Expected vars.D1_TABLE_SHARDS.table."));
    };
    if topology["routing"] != "buckets-v1"
        || table.is_empty()
        || !table
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_')
    {
        return Err(Error::msg("Only buckets-v1 logical tables are supported."));
    }
    if remote && persist_to.is_some() {
        return Err(Error::msg("--persist-to is local only."));
    }

    if let Some(target) = shards {
        let Some(bindings) = topology["bindings"].as_array() else {
            return Err(Error::msg("Expected an ordered list of D1 bindings."));
        };
        // A retry can observe the updated config after a lost final acknowledgement.
        if target != bindings.len() + 1 && !state.join("laravel-d1.json").exists() {
            return Err(Error::msg("Append exactly one D1 database at a time."));
        }
    }

    let totals: Option<Totals> = serde_json::from_value(topology["totals"].clone())?;
    if totals.as_ref().is_some_and(|settings| settings.install) {
        return Err(Error::msg(
            "Finish totals installation and remove install before maintenance.",
        ));
    }
    let definitions = totals.map(|settings| {
        bucket_totals::definitions(
            table,
            topology["key"].as_str().unwrap_or_default(),
            &settings.column,
            settings.minimum,
        )
    });

    let migrations = resolve::<Migrations>().await?;
    let catalog = migrations.for_connection(connection, false);
    catalog.validate().map_err(Error::msg)?;
    if !catalog.has_connection_targets() {
        return Err(Error::msg("No migrations target this D1 connection."));
    }
    let names = catalog.by_name().into_keys().collect::<Vec<_>>();
    let schema = if action == "expand" {
        Some(
            migration_schema(connection, table, &catalog)
                .await
                .map_err(|error| Error::msg(error.to_string()))?,
        )
    } else {
        None
    };
    let config =
        if !remote && action != "upgrade" && !config.to_string_lossy().ends_with(".local.jsonc") {
            let local = config.with_extension("local.jsonc");
            let mut copy = tempfile::NamedTempFile::new_in(&state)?;
            copy.write_all(source.as_bytes())?;
            copy.persist_noclobber(&local)?;
            local
        } else {
            config
        };

    let input = json!({
        "action": action, "shards": shards, "config": config, "remote": remote,
        "persistTo": persist_to, "names": names, "totals": definitions, "schema": schema, "topology": topology,
    });
    let result = invoke(root, &input)?;
    console.line(result);
    if action != "upgrade" {
        console.line(format!("Wrangler config: {}", config.display()));
    }
    Ok(())
}

#[derive(Deserialize)]
struct Generation {
    base: usize,
    count: usize,
}

// Keep the bucket algorithm in the same Rust module as the Worker. Wrangler
// reads the persisted generation before asking for the two ownership maps.
fn invoke(root: &Path, input: &Value) -> Result<String> {
    let scripts = tempfile::tempdir()?;
    let entry = scripts.path().join("wrangler.mjs");
    fs::write(
        scripts.path().join("operator.mjs"),
        include_str!("d1/operator.mjs"),
    )?;
    fs::write(&entry, include_str!("d1/wrangler.mjs"))?;
    let mut child = Command::new("npx")
        .current_dir(root)
        .args(["--yes", "--package=wrangler@4.170.0", "--", "node"])
        .arg(&entry)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut reader = BufReader::new(child.stdout.take().expect("piped stdout"));
    let mut writer = child.stdin.take().expect("piped stdin");
    let result = (|| -> Result<String> {
        writeln!(writer, "{input}")?;
        let mut line = String::new();
        reader.read_line(&mut line)?;
        let Generation { base, count } = serde_json::from_str(&line)?;
        if !(2..=bucket_map::BUCKETS).contains(&count) || !(2..=count).contains(&base) {
            return Err(Error::msg("Unsupported D1 generation."));
        }
        let owners = bucket_map::owners(base, count);
        let next = (count < bucket_map::BUCKETS).then(|| bucket_map::owners(base, count + 1));
        writeln!(writer, "{}", json!({"owners": owners, "next": next}))?;
        line.clear();
        reader.read_line(&mut line)?;
        Ok(line.trim().to_owned())
    })();
    drop(writer);
    if !child.wait()?.success() {
        return Err(Error::msg(
            "D1 command failed. Check the operator diagnostic before retrying.",
        ));
    }
    result
}

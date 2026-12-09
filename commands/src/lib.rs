mod starter;

use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    process::Command,
};

use laravel::{Error, Result, console::Console, container::Registrar, foundation::ServiceProvider};
use serde_json::json;
use toml::{Table, Value};

/// Adds the native console commands for setting up and running an existing app on Workers.
pub struct WorkersCommands;

impl ServiceProvider for WorkersCommands {
    fn register(&self, app: &mut Registrar) {
        app.discover(env!("CARGO_CRATE_NAME"));
    }
}

const CUSTOM_ENTRY: &str = "../workers/entry.rs";

#[derive(PartialEq, Eq)]
enum Entry {
    Default,
    Custom,
    Missing,
}

fn custom_entry_path(attr: &syn::Attribute) -> bool {
    if !attr.path().is_ident("path") {
        return false;
    }
    let Ok(value) = attr.meta.require_name_value() else {
        return false;
    };
    let syn::Expr::Lit(literal) = &value.value else {
        return false;
    };
    matches!(&literal.lit, syn::Lit::Str(path) if path.value() == CUSTOM_ENTRY)
}

fn library_entry(source: &str) -> Result<Entry> {
    let file = syn::parse_file(source)
        .map_err(|error| Error::msg(format!("Invalid src/lib.rs: {error}")))?;
    for item in file.items {
        match item {
            syn::Item::Macro(item)
                if item
                    .mac
                    .path
                    .segments
                    .last()
                    .is_some_and(|s| s.ident == "worker_entry") =>
            {
                return Ok(Entry::Default);
            }
            syn::Item::Mod(module) if module.attrs.iter().any(custom_entry_path) => {
                return Ok(Entry::Custom);
            }
            _ => {}
        }
    }
    Ok(Entry::Missing)
}

#[laravel::console::command("workers:doctor")]
async fn doctor(console: &mut Console) -> Result<()> {
    let root = &laravel::config().app.base_path;
    let project = Project::read(root)?;
    console.line(format!(
        "Laravel {} · {}",
        project.framework_version, project.name
    ));
    console.line(format!(
        "Worker entry: {}",
        match library_entry(&fs::read_to_string(root.join("src/lib.rs"))?)? {
            Entry::Default => "present (src/lib.rs)",
            Entry::Custom => status(root.join("workers/entry.rs")),
            Entry::Missing => "missing",
        }
    ));
    console.line(format!(
        "Wrangler config: {}",
        status(root.join("workers/wrangler.jsonc"))
    ));
    Ok(())
}

#[laravel::console::command("workers:setup")]
async fn setup(
    #[arg(long)] name: Option<String>,
    #[arg(long)] dry_run: bool,
    #[arg(long, value_delimiter = ',')] adapter_features: Vec<String>,
    console: &mut Console,
) -> Result<()> {
    let root = &laravel::config().app.base_path;
    let project = Project::read(root)?;
    let name = name.as_deref().unwrap_or(&project.name);
    if name.is_empty()
        || !name.as_bytes()[0].is_ascii_lowercase()
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    {
        return Err(Error::msg("Choose a lowercase Worker name with --name."));
    }

    let mut config = json!({
        "name": name,
        "main": "build/worker/shim.mjs",
        "compatibility_date": "2026-12-02",
        "build": {
            "command": "worker-build --release",
            "cwd": ".",
            "watch_dir": ["../src", "Cargo.toml"],
        },
    });
    let lib = root.join("src/lib.rs");
    let registered = library_entry(&fs::read_to_string(&lib)?)?;
    let custom = root.join("workers/entry.rs").is_file();
    if registered == Entry::Custom && !custom {
        return Err(Error::msg(
            "src/lib.rs references a missing workers/entry.rs. Restore the custom handler or remove its module declaration to use the default entry.",
        ));
    }
    if custom && registered != Entry::Default {
        config["build"]["watch_dir"]
            .as_array_mut()
            .expect("watch directories")
            .push(json!("entry.rs"));
    }
    if root.join("public").is_dir() {
        config["assets"] = json!({ "directory": "../public" });
    }
    // Existing Worker manifests may point at custom bindings or a different adapter revision.
    let official = !root.join("workers/Cargo.toml").exists() && starter::detected(root);
    let mut adapter_features = adapter_features;
    if official {
        for feature in ["vite", "inertia-ssr", "d1-database"] {
            if !adapter_features.iter().any(|value| value == feature) {
                adapter_features.push(feature.into());
            }
        }
        config["build"]["watch_dir"]
            .as_array_mut()
            .expect("watch directories")
            .extend(["../resources", "../database", "../vite.config.ts"].map(|path| json!(path)));
        config["build"]["command"] = json!(
            "npm --prefix .. run build && npm --prefix .. run build -- --ssr --mode workers-ssr && worker-build --release"
        );
    }
    if adapter_features.iter().any(|value| value == "d1-database") {
        config["d1_databases"] =
            json!([{ "binding": "DB", "database_name": format!("{name}-db") }]);
    }
    let broadcasting = adapter_features
        .iter()
        .any(|feature| feature == "broadcasting");
    if broadcasting {
        config["durable_objects"] =
            json!({ "bindings": [{ "name": "LIVE", "class_name": "LaravelBroadcastChannel" }] });
        config["migrations"] =
            json!([{ "tag": "v1", "new_sqlite_classes": ["LaravelBroadcastChannel"] }]);
    }
    let features = adapter_features;
    let workflows = features.iter().any(|feature| feature == "workflows");
    let mut build_features = Vec::new();
    let mut build_steps = String::new();
    let mut ignore = String::from("/.dev.vars\n/.tools/\n/.wrangler/\n/build/\n/target/\n");
    if workflows {
        let workflow_name = format!("{name}-workflows");
        if workflow_name.len() > 64 {
            return Err(Error::msg(
                "Choose a shorter Worker name so its Workflow name fits 64 characters.",
            ));
        }
        config["workflows"] = json!([{ "binding": "LARAVEL_WORKFLOWS", "class_name": "LaravelWorkflow", "name": workflow_name }]);
        config["main"] = json!(".entry.mjs");
        build_features.extend(["entrypoint-build", "workflows"]);
        build_steps.push_str("    laravel_workers::entrypoint_build::Entrypoint::new(\"./build/worker/shim.mjs\")\n        .registered_workflows()\n        .write(\".entry.mjs\")?;\n");
        ignore.push_str("/.entry.mjs\n");
    }

    let ssr = features.iter().any(|feature| feature == "inertia-ssr");
    if ssr {
        ignore.push_str("/.ssr/\n");
    }
    let vite_entry = ["resources/js/app.tsx", "resources/js/app.ts"]
        .into_iter()
        .find(|entry| root.join(entry).is_file());
    let vite = features.iter().any(|feature| feature == "vite");
    if ssr
        && vite
        && let Some(entry) = vite_entry
    {
        build_features.push("vite-build");
        build_steps.push_str(&format!("    laravel_workers::vite_build::generate(\"../public\", {entry:?}, \"resources/js/pages/\")?;\n"));
    }
    let entry_source = if custom {
        "#[path = \"../workers/entry.rs\"]\nmod workers_entry;"
    } else if vite && !build_features.contains(&"vite-build") {
        "laravel_workers::worker_entry!(crate::configure(), views = false);"
    } else {
        "laravel_workers::worker_entry!(crate::configure());"
    };
    let build_script = format!(
        "fn main() -> Result<(), Box<dyn std::error::Error>> {{\n{build_steps}    Ok(())\n}}\n"
    );
    if !build_features.is_empty() {
        config["build"]["watch_dir"]
            .as_array_mut()
            .expect("watch directories")
            .push(json!("build.rs"));
    }
    let config = format!("{}\n", serde_json::to_string_pretty(&config)?);
    let manifest = project.worker_manifest(&features, &build_features)?;
    let mut files = vec![
        ("workers/Cargo.toml", manifest.as_str()),
        ("workers/wrangler.jsonc", config.as_str()),
        ("workers/.gitignore", ignore.as_str()),
        (
            "workers/rust-toolchain.toml",
            include_str!("../../rust-toolchain.toml"),
        ),
    ];
    if !build_features.is_empty() {
        let manifest_path = root.join("workers/Cargo.toml");
        if manifest_path.exists() && !root.join("workers/build.rs").exists() {
            let existing = fs::read_to_string(manifest_path)?.parse::<Table>()?;
            let enabled = existing
                .get("build-dependencies")
                .and_then(|dependencies| dependencies.get("laravel-workers"))
                .and_then(|adapter| adapter.get("features"))
                .and_then(Value::as_array);
            let missing: Vec<_> = build_features
                .iter()
                .copied()
                .filter(|feature| {
                    !enabled.is_some_and(|features| {
                        features
                            .iter()
                            .any(|value| value.as_str() == Some(*feature))
                    })
                })
                .collect();
            if !missing.is_empty() {
                return Err(Error::msg(format!(
                    "To generate workers/build.rs with your existing workers/Cargo.toml, enable {} on the laravel-workers build dependency.",
                    missing.join(", ")
                )));
            }
        }
        files.push(("workers/build.rs", build_script.as_str()));
    }
    if !dry_run {
        fs::create_dir_all(root.join("workers"))?;
    }
    if official {
        starter::configure(root, &project.adapter_rev, dry_run, console)?;
        starter::link_database(root, dry_run, console)?;
    }
    for (relative, contents) in files {
        let path = root.join(relative);
        if path.exists() {
            console.line(format!("Keep {relative}"));
        } else if dry_run {
            console.line(format!("Create {relative}"));
        } else {
            create_file(&path, contents)?;
            console.line(format!("Created {relative}"));
        }
    }
    if registered == Entry::Missing {
        if dry_run {
            console.line("Register Worker entry in src/lib.rs");
        } else {
            let mut file = OpenOptions::new().append(true).open(lib)?;
            writeln!(file, "\n#[cfg(target_arch = \"wasm32\")]\n{entry_source}")?;
            console.line("Registered Worker entry in src/lib.rs");
        }
    }

    Ok(())
}

#[laravel::console::command("workers:dev")]
async fn dev(#[arg(long, default_value_t = 8787)] port: u16) -> Result<u8> {
    let workers = std::path::absolute(laravel::config().app.base_path.join("workers"))?;
    if !workers.join("wrangler.jsonc").is_file() {
        return Err(Error::msg("Run laravel workers:setup first."));
    }
    let secrets = workers.join(".dev.vars");
    if !secrets.exists() {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let mut file = options.open(secrets)?;
        let key = laravel::crypt::Encrypter::generate_key(laravel::config().app.cipher);
        writeln!(file, "APP_KEY={key}")?;
    }

    let tools = workers.join(".tools");
    let path = std::env::join_paths(std::iter::once(tools.join("bin")).chain(
        std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()),
    ))?;
    let worker_build = Command::new("worker-build")
        .env("PATH", &path)
        .arg("--version")
        .output();
    if !worker_build
        .is_ok_and(|output| output.status.success() && output.stdout.trim_ascii() == b"0.9.0")
    {
        let installed = Command::new("cargo")
            .current_dir(&workers)
            .args([
                "install",
                "worker-build",
                "--version",
                "=0.9.0",
                "--locked",
                "--root",
            ])
            .arg(&tools)
            .status()?;
        if !installed.success() {
            return Err(Error::msg("Could not install worker-build 0.9.0."));
        }
    }

    let status = Command::new("npx")
        .env("PATH", &path)
        .current_dir(&workers)
        .args([
            "--yes",
            "wrangler@4.170.0",
            "dev",
            "--local",
            "--config",
            "wrangler.jsonc",
            "--port",
        ])
        .arg(port.to_string())
        .status()?;
    Ok(status
        .code()
        .and_then(|code| u8::try_from(code).ok())
        .unwrap_or(1))
}

struct Project {
    name: String,
    framework_version: String,
    adapter_rev: String,
    dependencies: Table,
}

impl Project {
    fn read(root: &Path) -> Result<Self> {
        let manifest = fs::read_to_string(root.join("Cargo.toml"))?.parse::<Table>()?;
        let lock = fs::read_to_string(root.join("Cargo.lock"))?.parse::<Table>()?;
        let name = manifest
            .get("package")
            .and_then(|package| package.get("name"))
            .and_then(Value::as_str)
            .ok_or_else(|| Error::msg("Cargo.toml must contain a named package."))?
            .to_owned();
        let package = |name| {
            lock.get("package")
                .and_then(Value::as_array)
                .and_then(|packages| {
                    packages
                        .iter()
                        .find(|package| package.get("name").and_then(Value::as_str) == Some(name))
                })
        };
        let framework_version = package("laravel-rust")
            .and_then(|package| package.get("version"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        if framework_version != "0.3.0" {
            return Err(Error::msg(format!(
                "Workers setup expects Laravel Rust 0.3.0; found {framework_version:?}."
            )));
        }
        let adapter_rev = package("laravel-workers")
            .and_then(|package| package.get("source"))
            .and_then(Value::as_str)
            .and_then(|source| source.rsplit_once('#'))
            .map(|(_, rev)| rev)
            .ok_or_else(|| {
                Error::msg("Install laravel-workers from its Git repository before running setup.")
            })?;
        let mut dependencies = manifest
            .get("dependencies")
            .and_then(Value::as_table)
            .cloned()
            .unwrap_or_default();
        dependencies.remove("laravel-workers");
        Ok(Self {
            name,
            framework_version: framework_version.into(),
            adapter_rev: adapter_rev.into(),
            dependencies,
        })
    }

    fn worker_manifest(&self, features: &[String], build_features: &[&str]) -> Result<String> {
        let mut dependencies = self.dependencies.clone();
        let laravel = framework_dependency(dependencies.remove("laravel-rust").as_ref())?;
        dependencies.retain(|name, dependency| {
            let package = dependency
                .get("package")
                .and_then(Value::as_str)
                .unwrap_or(name);
            if package == "mimalloc" {
                return false;
            }
            if package == "tokio" {
                restrict_tokio_features(dependency);
            }
            true
        });
        dependencies.insert("laravel-rust".into(), Value::Table(laravel));
        dependencies.insert(
            "laravel-workers".into(),
            toml::Value::try_from(json!({
                "git": "https://github.com/bosunski/laravel-workers-adapter.git",
                "rev": self.adapter_rev,
                "features": features,
            }))?,
        );
        dependencies.insert(
            "worker".into(),
            toml::Value::try_from(json!({ "version": "=0.9.0", "features": ["http"] }))?,
        );
        let manifest = toml::Value::try_from(json!({
            "package": {
                "name": format!("{}-worker", self.name),
                "version": "0.1.0",
                "edition": "2024",
                "rust-version": "1.99",
                "publish": false,
                "metadata": { "wasm-pack": { "profile": { "release": {
                    "wasm-opt": ["-Oz", "--strip-debug", "--strip-producers"]
                } } } },
            },
            "lib": { "name": "app", "path": "../src/lib.rs", "crate-type": ["cdylib"] },
            "profile": { "release": { "opt-level": "z", "lto": true, "codegen-units": 1, "strip": "debuginfo" } },
        }))?;
        let mut manifest = manifest
            .as_table()
            .cloned()
            .expect("Worker manifest is a table");
        if features.iter().any(|feature| feature == "inertia-ssr") {
            dependencies
                .entry("wasm-bindgen")
                .or_insert_with(|| Value::String("0.2".into()));
        }
        if !build_features.is_empty() {
            let mut adapter = dependencies["laravel-workers"].clone();
            adapter["features"] = toml::Value::try_from(build_features)?;
            manifest.insert(
                "build-dependencies".into(),
                Value::Table(Table::from_iter([("laravel-workers".into(), adapter)])),
            );
        }
        manifest.insert("dependencies".into(), Value::Table(dependencies));
        Ok(toml::to_string_pretty(&manifest)?)
    }
}

fn framework_dependency(app: Option<&Value>) -> Result<Table> {
    let adapter = include_str!("../../Cargo.toml").parse::<Table>()?;
    let mut framework =
        adapter["target"]["cfg(target_arch = \"wasm32\")"]["dependencies"]["laravel-rust"]
            .as_table()
            .expect("adapter pins the framework in a dependency table")
            .clone();
    let Some(app) = app else {
        return Ok(framework);
    };

    framework["default-features"] = Value::Boolean(
        app.get("default-features")
            .and_then(Value::as_bool)
            .unwrap_or(true),
    );
    if let Some(features) = app.get("features").and_then(Value::as_array) {
        let portable = [
            "default",
            "database",
            "database-external-sqlite",
            "inertia",
            "minijinja",
            "opentelemetry",
            "search",
        ];
        framework.insert(
            "features".into(),
            Value::Array(
                features
                    .iter()
                    .filter(|value| {
                        value
                            .as_str()
                            .is_some_and(|feature| portable.contains(&feature))
                    })
                    .cloned()
                    .collect(),
            ),
        );
    }
    Ok(framework)
}

fn restrict_tokio_features(dependency: &mut Value) {
    let Some(features) = dependency.get_mut("features").and_then(Value::as_array_mut) else {
        return;
    };
    let supported = ["sync", "macros", "io-util", "rt", "time"];
    let full = features.iter().any(|value| value.as_str() == Some("full"));
    let runtime = features
        .iter()
        .any(|value| value.as_str() == Some("rt-multi-thread"));
    *features = supported
        .into_iter()
        .filter(|feature| {
            full || (*feature == "rt" && runtime)
                || features.iter().any(|value| value.as_str() == Some(feature))
        })
        .map(|feature| Value::String(feature.into()))
        .collect();
}

fn status(path: PathBuf) -> &'static str {
    if path.exists() { "present" } else { "missing" }
}

fn create_file(path: &Path, contents: &str) -> Result<()> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?
        .write_all(contents.as_bytes())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_registered_entries_without_matching_comments() -> Result<()> {
        assert!(library_entry("// laravel_workers::worker_entry!(app());")? == Entry::Missing);
        assert!(
            library_entry("laravel_workers::worker_entry!(app(), views = false);")?
                == Entry::Default
        );
        assert!(
            library_entry(r#"#[path = "../workers/entry.rs"] mod custom_handler;"#)?
                == Entry::Custom
        );
        Ok(())
    }

    fn manifest(app_dependencies: &str) -> Result<Table> {
        let project = Project {
            name: "example".into(),
            framework_version: "0.3.0".into(),
            adapter_rev: "test-revision".into(),
            dependencies: app_dependencies.parse()?,
        };
        Ok(project
            .worker_manifest(&["inertia-ssr".into()], &[])?
            .parse()?)
    }

    #[test]
    fn generates_a_worker_manifest_from_starter_dependencies() -> Result<()> {
        let worker = manifest(
            r#"
            laravel-rust = { version = "0.3", features = ["database-sqlite", "redis", "sqs"] }
            mimalloc = "0.1"
            tokio = { version = "1", features = ["fs", "io-util", "macros"] }
            serde = { version = "1", features = ["derive"] }
        "#,
        )?;
        let deps = &worker["dependencies"];

        assert!(deps.get("mimalloc").is_none());
        assert_eq!(
            deps["tokio"]["features"],
            Value::try_from(["macros", "io-util"])?
        );
        assert_eq!(deps["serde"]["features"], Value::try_from(["derive"])?);
        assert_eq!(
            deps["laravel-rust"]["default-features"].as_bool(),
            Some(true)
        );
        assert_eq!(
            deps["laravel-rust"]["features"].as_array().unwrap().len(),
            0
        );
        assert_eq!(
            worker["profile"]["release"]["strip"].as_str(),
            Some("debuginfo")
        );
        assert_eq!(
            worker["package"]["metadata"]["wasm-pack"]["profile"]["release"]["wasm-opt"],
            Value::try_from(["-Oz", "--strip-debug", "--strip-producers"])?
        );
        Ok(())
    }

    #[test]
    fn preserves_explicit_view_features_and_restricts_renamed_dependencies() -> Result<()> {
        let worker = manifest(
            r#"
            laravel-rust = { version = "0.3", default-features = false, features = ["minijinja", "inertia", "database-postgres"] }
            allocator = { package = "mimalloc", version = "0.1" }
            runtime = { package = "tokio", version = "1", features = ["full"] }
        "#,
        )?;
        let deps = &worker["dependencies"];

        assert!(deps.get("allocator").is_none());
        assert_eq!(
            deps["runtime"]["features"],
            Value::try_from(["sync", "macros", "io-util", "rt", "time"])?
        );
        assert_eq!(
            deps["laravel-rust"]["default-features"].as_bool(),
            Some(false)
        );
        assert_eq!(
            deps["laravel-rust"]["features"],
            Value::try_from(["minijinja", "inertia"])?
        );
        Ok(())
    }
}

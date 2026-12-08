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
        status(root.join("workers/entry.rs"))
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
            "watch_dir": ["../src", "entry.rs", "Cargo.toml"],
        },
    });
    if root.join("public").is_dir() {
        config["assets"] = json!({ "directory": "../public" });
    }
    let config = format!("{}\n", serde_json::to_string_pretty(&config)?);
    let manifest = project.worker_manifest(&adapter_features)?;
    let files = [
        ("workers/Cargo.toml", manifest.as_str()),
        ("workers/wrangler.jsonc", config.as_str()),
        ("workers/entry.rs", include_str!("commands/entry.rs.txt")),
        (
            "workers/.gitignore",
            "/.dev.vars\n/.tools/\n/.wrangler/\n/build/\n/target/\n",
        ),
        (
            "workers/rust-toolchain.toml",
            include_str!("../rust-toolchain.toml"),
        ),
    ];
    let entry =
        "#[cfg(target_arch = \"wasm32\")]\n#[path = \"../workers/entry.rs\"]\nmod workers_entry;";
    let lib = root.join("src/lib.rs");
    let source = fs::read_to_string(&lib)?;
    if !dry_run {
        fs::create_dir_all(root.join("workers"))?;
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
    if !source.contains("mod workers_entry;") {
        if dry_run {
            console.line("Register workers/entry.rs in src/lib.rs");
        } else {
            let mut file = OpenOptions::new().append(true).open(lib)?;
            writeln!(file, "\n{entry}")?;
            console.line("Registered workers/entry.rs in src/lib.rs");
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
        dependencies.remove("laravel-rust");
        dependencies.remove("laravel-workers");
        Ok(Self {
            name,
            framework_version: framework_version.into(),
            adapter_rev: adapter_rev.into(),
            dependencies,
        })
    }

    fn worker_manifest(&self, features: &[String]) -> Result<String> {
        let framework = include_str!("../Cargo.toml").parse::<Table>()?;
        let laravel =
            framework["target"]["cfg(target_arch = \"wasm32\")"]["dependencies"]["laravel-rust"]
                .clone();
        let mut dependencies = self.dependencies.clone();
        dependencies.insert("laravel-rust".into(), laravel);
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
            },
            "lib": { "name": "app", "path": "../src/lib.rs", "crate-type": ["cdylib"] },
            "profile": { "release": { "opt-level": "z", "lto": true, "codegen-units": 1 } },
        }))?;
        let mut manifest = manifest
            .as_table()
            .cloned()
            .expect("Worker manifest is a table");
        manifest.insert("dependencies".into(), Value::Table(dependencies));
        Ok(toml::to_string_pretty(&manifest)?)
    }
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

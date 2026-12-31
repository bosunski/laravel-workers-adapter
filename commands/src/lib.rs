mod build;
mod d1;
mod manifest;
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
use toml_edit::DocumentMut;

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
        status(root.join("wrangler.jsonc"))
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
        "main": "target/workers/entry.mjs",
        "compatibility_date": "2026-12-02",
        "build": {
            "command": "cargo run --quiet -- workers:build",
            "cwd": ".",
            "watch_dir": ["src", "Cargo.toml"],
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
            .push(json!("workers/entry.rs"));
    }
    if root.join("public").is_dir() {
        config["assets"] = json!({ "directory": "public" });
    }
    if root.join("workers/Cargo.toml").exists() {
        return Err(Error::msg(
            "Found a separate workers/Cargo.toml. Move its custom bindings and dependencies to the application root before running setup.",
        ));
    }
    let official = starter::detected(root);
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
            .extend(["resources", "database", "vite.config.ts"].map(|path| json!(path)));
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
    if workflows {
        let workflow_name = format!("{name}-workflows");
        if workflow_name.len() > 64 {
            return Err(Error::msg(
                "Choose a shorter Worker name so its Workflow name fits 64 characters.",
            ));
        }
        config["workflows"] = json!([{ "binding": "LARAVEL_WORKFLOWS", "class_name": "LaravelWorkflow", "name": workflow_name }]);
    }

    let ssr = features.iter().any(|feature| feature == "inertia-ssr");
    let vite_entry = ["resources/js/app.tsx", "resources/js/app.ts"]
        .into_iter()
        .find(|entry| root.join(entry).is_file());
    let vite = features.iter().any(|feature| feature == "vite");
    let views = ssr && vite && vite_entry.is_some();
    let entry_source = if custom {
        "#[path = \"../workers/entry.rs\"]\nmod workers_entry;"
    } else if vite && !views {
        "laravel_workers::worker_entry!(crate::configure(), views = false);"
    } else {
        "laravel_workers::worker_entry!(crate::configure());"
    };
    let config = format!("{}\n", serde_json::to_string_pretty(&config)?);
    let manifest_path = root.join("Cargo.toml");
    let original = fs::read_to_string(&manifest_path)?;
    let mut manifest = original.parse::<DocumentMut>()?;
    manifest::configure(&mut manifest, &features)?;
    let updated = manifest.to_string();
    let ignore_path = root.join(".gitignore");
    let mut ignore = match fs::read_to_string(&ignore_path) {
        Ok(source) => source,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(error) => return Err(error.into()),
    };
    let original_ignore = ignore.len();
    for pattern in [
        "/.dev.vars",
        "/.wrangler/",
        "/wrangler.local.jsonc",
        "/target/",
    ] {
        if !ignore
            .lines()
            .any(|line| line.trim_end_matches('/') == pattern.trim_end_matches('/'))
        {
            if !ignore.is_empty() && !ignore.ends_with('\n') {
                ignore.push('\n');
            }
            ignore.push_str(pattern);
            ignore.push('\n');
        }
    }
    if official {
        starter::configure(root, &project.adapter_rev, dry_run, console)?;
    }
    if updated != original {
        console.line("Configure native and Wasm targets in Cargo.toml");
        if !dry_run {
            fs::write(manifest_path, updated)?;
        }
    }
    if ignore.len() != original_ignore {
        console.line("Ignore Worker output and local secrets in .gitignore");
        if !dry_run {
            fs::write(ignore_path, ignore)?;
        }
    }
    let files = [
        ("wrangler.jsonc", config.as_str()),
        (
            "rust-toolchain.toml",
            include_str!("../../rust-toolchain.toml"),
        ),
    ];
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

    if !dry_run {
        let status = Command::new("cargo")
            .current_dir(root)
            .args([
                "metadata",
                "--format-version",
                "1",
                "--filter-platform",
                "wasm32-unknown-unknown",
            ])
            .stdout(std::process::Stdio::null())
            .status()?;
        if !status.success() {
            return Err(Error::msg(
                "Cargo could not resolve the application's native and Wasm dependencies.",
            ));
        }
    }

    Ok(())
}

#[laravel::console::command("workers:dev")]
async fn dev(#[arg(long, default_value_t = 8787)] port: u16) -> Result<u8> {
    let workers = std::path::absolute(&laravel::config().app.base_path)?;
    if !workers.join("wrangler.jsonc").is_file() {
        return Err(Error::msg("Run laravel workers:setup first."));
    }
    let config = if workers.join("wrangler.local.jsonc").is_file() {
        "wrangler.local.jsonc"
    } else {
        "wrangler.jsonc"
    };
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

    let path = worker_build_path(&workers.join("target/workers"))?;
    let status = Command::new("npx")
        .env("PATH", &path)
        .current_dir(&workers)
        .args([
            "--yes",
            "wrangler@4.170.0",
            "dev",
            "--local",
            "--config",
            config,
            "--port",
        ])
        .arg(port.to_string())
        .status()?;
    Ok(status
        .code()
        .and_then(|code| u8::try_from(code).ok())
        .unwrap_or(1))
}

fn worker_build_path(workers: &Path) -> Result<std::ffi::OsString> {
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
        fs::create_dir_all(workers)?;
        let installed = Command::new("cargo")
            .current_dir(workers)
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

    Ok(path)
}

struct Project {
    name: String,
    framework_version: String,
    adapter_rev: String,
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
        Ok(Self {
            name,
            framework_version: framework_version.into(),
            adapter_rev: adapter_rev.into(),
        })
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
}

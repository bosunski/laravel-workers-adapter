use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    process::Command,
};

use laravel::{Error, Result};
use laravel_workers_build::{entrypoint::Entrypoint, vite};
use serde::Deserialize;

#[derive(Default, Deserialize)]
#[serde(default)]
struct Bindings {
    durable_objects: Objects,
    workflows: Vec<Class>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct Objects {
    bindings: Vec<Class>,
}

#[derive(Deserialize)]
struct Class {
    class_name: String,
    script_name: Option<String>,
}

#[derive(Deserialize)]
struct Config {
    #[serde(flatten)]
    root: Bindings,
    #[serde(default)]
    env: BTreeMap<String, Bindings>,
}

impl Config {
    fn entry(&self) -> Result<String> {
        let mut classes = BTreeSet::new();
        let mut workflows = false;
        for bindings in std::iter::once(&self.root).chain(self.env.values()) {
            for object in &bindings.durable_objects.bindings {
                if object.script_name.is_none() {
                    classes.insert(object.class_name.as_str());
                }
            }
            workflows |= bindings.workflows.iter().any(|binding| {
                binding.script_name.is_none() && binding.class_name == "LaravelWorkflow"
            });
        }
        let mut entry = Entrypoint::new("./build/worker/shim.mjs");
        for class in classes {
            entry.durable_object(class);
        }
        if workflows {
            entry.registered_workflows();
        }
        Ok(entry.source()?)
    }
}

fn run(command: &mut Command) -> Result<()> {
    let status = command.status()?;
    if !status.success() {
        return Err(Error::msg(format!(
            "{:?} exited with {status}",
            command.get_program()
        )));
    }
    Ok(())
}

#[laravel::console::command("workers:build")]
async fn build() -> Result<()> {
    let root = &laravel::config().app.base_path;
    let output_dir = root.join("target/workers");
    let config: Config =
        serde_json_lenient::from_str(&fs::read_to_string(root.join("wrangler.jsonc"))?)?;
    let source = config.entry()?;
    let mut worker_build = Command::new("worker-build");
    worker_build
        .current_dir(root)
        .env("PATH", super::worker_build_path(&output_dir)?)
        .env("CARGO_PROFILE_RELEASE_LTO", "true")
        .env("CARGO_PROFILE_RELEASE_CODEGEN_UNITS", "1")
        .env("CARGO_PROFILE_RELEASE_OPT_LEVEL", "z")
        .env("CARGO_PROFILE_RELEASE_STRIP", "debuginfo")
        .args(["--release", "--out-dir", "target/workers/build"]);

    let manifest: toml::Table = fs::read_to_string(root.join("Cargo.toml"))?.parse()?;
    let features = manifest
        .get("target")
        .and_then(|targets| targets.get(super::manifest::WASM))
        .and_then(|wasm| wasm.get("dependencies"))
        .and_then(|deps| deps.get("laravel-workers"))
        .and_then(|dep| dep.get("features"))
        .and_then(toml::Value::as_array);
    let enabled = |name| {
        features.is_some_and(|values| values.iter().any(|value| value.as_str() == Some(name)))
    };
    if enabled("vite")
        && enabled("inertia-ssr")
        && let Some(entry) = ["resources/js/app.tsx", "resources/js/app.ts"]
            .into_iter()
            .find(|entry| root.join(entry).is_file())
    {
        if super::starter::detected(root) {
            run(Command::new("npm").current_dir(root).args(["run", "build"]))?;
            run(Command::new("npm").current_dir(root).args([
                "run",
                "build",
                "--",
                "--ssr",
                "--mode",
                "workers-ssr",
            ]))?;
        }
        let output = output_dir.join("ssr/vite-tags.json");
        fs::create_dir_all(output_dir.join("ssr"))?;
        let version = vite::write_tags(&root.join("public"), entry, "resources/js/pages/", &output)
            .map_err(|error| Error::msg(error.to_string()))?;
        worker_build
            .env("LARAVEL_WORKERS_VITE_TAGS", std::path::absolute(output)?)
            .env("VITE_ASSET_VERSION", version);
    }
    run(&mut worker_build)?;
    let entry_path = output_dir.join("entry.mjs");
    if fs::read_to_string(&entry_path).ok().as_deref() != Some(&source) {
        fs::write(entry_path, source)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_local_exports_once_across_bindings_and_environments() -> Result<()> {
        let config: Config = serde_json_lenient::from_str(
            r#"{
            // The same class has different bindings in different environments.
            "durable_objects": {"bindings": [{"class_name": "Timeline"}]},
            "env": {"test": {
                "durable_objects": {"bindings": [
                    {"class_name": "Timeline"}, {"class_name": "Inbox"},
                    {"class_name": "External", "script_name": "elsewhere"},
                ]},
                "workflows": [{"class_name": "LaravelWorkflow"}],
            }},
        }"#,
        )?;
        let source = config.entry()?;
        assert_eq!(source.matches("as \"Timeline\"").count(), 1);
        assert!(source.contains("as \"Inbox\""));
        assert!(source.contains("as \"LaravelWorkflow\""));
        assert!(!source.contains("External"));
        Ok(())
    }
}

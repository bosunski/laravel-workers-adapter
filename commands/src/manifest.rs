use laravel::{Error, Result};
use toml_edit::{Array, DocumentMut, InlineTable, Item, Table, Value, value};

const NATIVE: &str = r#"cfg(not(target_arch = "wasm32"))"#;
pub(super) const WASM: &str = r#"cfg(target_arch = "wasm32")"#;

pub(super) fn configure(doc: &mut DocumentMut, features: &[String]) -> Result<()> {
    for path in [
        &["lib"][..],
        &["patch", "crates-io"],
        &["target", NATIVE, "dependencies"],
        &["target", WASM, "dependencies"],
        &["package", "metadata", "wasm-pack", "profile", "release"],
    ] {
        ensure_table(doc.as_table_mut(), path)?;
    }
    let mut crate_types = doc
        .get("lib")
        .and_then(|lib| lib.get("crate-type"))
        .map(|item| {
            item.as_array()
                .cloned()
                .ok_or_else(|| Error::msg("Expected lib.crate-type to be an array."))
        })
        .transpose()?
        .unwrap_or_default();
    for kind in ["rlib", "cdylib"] {
        if !crate_types.iter().any(|v| v.as_str() == Some(kind)) {
            crate_types.push(kind);
        }
    }
    doc["lib"]["crate-type"] = value(crate_types);

    let adapter = include_str!("../../Cargo.toml").parse::<DocumentMut>()?;
    let fork = &adapter["target"][WASM]["dependencies"]["laravel-rust"];
    let mut patch = InlineTable::new();
    for field in ["git", "rev"] {
        patch.insert(field, fork[field].as_value().unwrap().clone());
    }
    let entry = &mut doc["patch"]["crates-io"]["laravel-rust"];
    if entry.is_none() {
        *entry = value(patch);
    } else if ["git", "rev"]
        .into_iter()
        .any(|key| entry.get(key).and_then(Item::as_str) != fork[key].as_str())
    {
        return Err(Error::msg(
            "The existing Laravel framework patch differs from the adapter's pinned fork.",
        ));
    }

    split_dependencies(doc, features)?;
    let deps = &mut doc["target"][WASM]["dependencies"];
    if deps.get("laravel-workers").is_none() {
        let native_adapter = doc["target"][NATIVE]["dependencies"]
            .get("laravel-workers")
            .cloned()
            .ok_or_else(|| {
                Error::msg("Install laravel-workers with commands enabled before running setup.")
            })?;
        let mut worker_adapter = native_adapter;
        set_features(&mut worker_adapter, features)?;
        doc["target"][WASM]["dependencies"]["laravel-workers"] = worker_adapter;
    }
    let deps = &mut doc["target"][WASM]["dependencies"];
    if deps.get("worker").is_none()
        && doc
            .get("dependencies")
            .and_then(|deps| deps.get("worker"))
            .is_none()
    {
        doc["target"][WASM]["dependencies"]["worker"] =
            adapter["target"][WASM]["dependencies"]["worker"].clone();
    }
    if features
        .iter()
        .any(|v| matches!(v.as_str(), "do-database" | "inertia-ssr"))
        && doc
            .get("dependencies")
            .and_then(|deps| deps.get("wasm-bindgen"))
            .is_none()
        && doc["target"][WASM]["dependencies"]
            .get("wasm-bindgen")
            .is_none()
    {
        doc["target"][WASM]["dependencies"]["wasm-bindgen"] = value("0.2");
    }
    let opt = &mut doc["package"]["metadata"]["wasm-pack"]["profile"]["release"]["wasm-opt"];
    if opt.is_none() {
        *opt = value(
            ["-Oz", "--strip-debug", "--strip-producers"]
                .into_iter()
                .collect::<Array>(),
        );
    }
    Ok(())
}

// Use section headers for new tables so each dependency gets its own editable line.
fn ensure_table(mut table: &mut dyn toml_edit::TableLike, path: &[&str]) -> Result<()> {
    for (index, key) in path.iter().enumerate() {
        let item = table.entry(key).or_insert_with(|| {
            let mut section = Table::new();
            section.set_implicit(index + 1 < path.len());
            Item::Table(section)
        });
        table = item.as_table_like_mut().ok_or_else(|| {
            Error::msg(format!(
                "Expected {} to be a table in Cargo.toml.",
                path.join(".")
            ))
        })?;
    }
    Ok(())
}

fn set_features(dependency: &mut Item, features: &[String]) -> Result<()> {
    if let Some(version) = dependency.as_str() {
        let mut table = InlineTable::new();
        table.insert("version", Value::from(version));
        *dependency = value(table);
    }
    let table = dependency
        .as_table_like_mut()
        .ok_or_else(|| Error::msg("Invalid laravel-workers dependency."))?;
    table.insert(
        "features",
        value(features.iter().map(String::as_str).collect::<Array>()),
    );
    Ok(())
}

fn split_dependencies(doc: &mut DocumentMut, features: &[String]) -> Result<()> {
    let mut native = Table::new();
    let mut wasm = Table::new();
    if let Some(shared) = doc
        .get_mut("dependencies")
        .and_then(Item::as_table_like_mut)
    {
        let keys: Vec<String> = shared.iter().map(|(key, _)| key.to_owned()).collect();
        for key in keys {
            let item = shared.get(&key).unwrap();
            let package = item.get("package").and_then(Item::as_str).unwrap_or(&key);
            let portable = match package {
                "mimalloc" => None,
                "laravel-workers" => {
                    let mut dependency = item.clone();
                    set_features(&mut dependency, features)?;
                    Some(dependency)
                }
                "laravel-rust" | "tokio" => Some(portable_dependency(item, package)),
                _ => continue,
            };
            native.insert(&key, shared.remove(&key).unwrap());
            if let Some(item) = portable {
                wasm.insert(&key, item);
            }
        }
    }
    for (target, additions) in [(NATIVE, native), (WASM, wasm)] {
        let deps = &mut doc["target"][target]["dependencies"];
        for (key, item) in additions {
            if deps.get(&key).is_some() {
                return Err(Error::msg(format!(
                    "Resolve overlapping shared and target-specific {key} dependencies in Cargo.toml."
                )));
            }
            deps[&key] = item;
        }
    }
    Ok(())
}

fn portable_dependency(native: &Item, package: &str) -> Item {
    let mut dependency = native.clone();
    if let Some(features) = dependency.get_mut("features").and_then(Item::as_array_mut) {
        let has = |name| {
            features
                .iter()
                .any(|feature| feature.as_str() == Some(name))
        };
        let portable: Array = if package == "tokio" {
            ["sync", "macros", "io-util", "rt", "time"]
                .into_iter()
                .filter(|name| {
                    has("full") || has(name) || (*name == "rt" && has("rt-multi-thread"))
                })
                .collect()
        } else {
            [
                "default",
                "database",
                "database-external-sqlite",
                "inertia",
                "minijinja",
                "opentelemetry",
                "search",
            ]
            .into_iter()
            .filter(|name| has(name))
            .collect()
        };
        *features = portable;
    }
    dependency
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_only_platform_dependencies_and_preserves_settings_on_rerun() -> Result<()> {
        let mut doc = r#"
[package]
name = "sample"
version = "0.1.0"
[dependencies]
# Shared application dependency.
serde = "1"
laravel-rust = { version = "0.3", default-features = false, features = ["database-postgres","inertia"] }
laravel-workers = { git = "https://example.com/adapter", features = ["commands"] }
alloc = { package = "mimalloc", version = "0.1" }
runtime = { package = "tokio", version = "1", features = ["full"] }
"#.parse::<DocumentMut>()?;
        configure(&mut doc, &["inertia-ssr".into()])?;
        let native = &doc["target"][NATIVE]["dependencies"];
        let wasm = &doc["target"][WASM]["dependencies"];
        assert!(native.get("alloc").is_some());
        assert!(wasm.get("alloc").is_none());
        assert_eq!(native["runtime"]["features"][0].as_str(), Some("full"));
        assert_eq!(wasm["runtime"]["features"].as_array().unwrap().len(), 5);
        assert_eq!(
            wasm["laravel-rust"]["default-features"].as_bool(),
            Some(false)
        );
        assert_eq!(
            wasm["laravel-rust"]["features"].as_array().unwrap().len(),
            1
        );
        assert_eq!(
            wasm["laravel-rust"]["features"][0].as_str(),
            Some("inertia")
        );
        assert_eq!(
            wasm["laravel-workers"]["features"][0].as_str(),
            Some("inertia-ssr")
        );
        assert!(wasm.get("wasm-bindgen").is_some());
        let first = doc.to_string();
        assert!(first.contains("# Shared application dependency."));
        assert!(first.contains("[target.'cfg(target_arch = \"wasm32\")'.dependencies]"));
        let mut rerun = first.parse()?;
        configure(&mut rerun, &[])?;
        assert_eq!(first, rerun.to_string());
        Ok(())
    }
}

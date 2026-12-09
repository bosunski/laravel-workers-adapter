use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Generate embedded Vite tags for the official Inertia starter's layout.
pub fn starter() -> Result<(), Box<dyn std::error::Error>> {
    generate("../public", "resources/js/app.tsx", "resources/js/pages/")
}

/// Generate embedded tags for an application entry and its page entries.
/// The public directory is relative to the Worker Cargo manifest.
pub fn generate(public: &str, app: &str, pages: &str) -> Result<(), Box<dyn std::error::Error>> {
    let public = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR")?).join(public);
    println!(
        "cargo::rerun-if-changed={}",
        vite::Vite::with_public_dir(&public)
            .manifest_path()
            .display()
    );
    let output = PathBuf::from(std::env::var("OUT_DIR")?).join("vite-tags.json");
    let version = write_tags(&public, app, pages, &output)?;
    println!("cargo::rustc-env=VITE_ASSET_VERSION={version}");
    println!(
        "cargo::rustc-env=LARAVEL_WORKERS_VITE_TAGS={}",
        output.display()
    );
    Ok(())
}

pub fn write_tags(
    public: &Path,
    app: &str,
    pages: &str,
    output: &Path,
) -> Result<String, Box<dyn std::error::Error>> {
    let vite = vite::Vite::with_public_dir(public)
        .hot_file(public.join("build/.worker-hot"))
        .watch(false);
    let manifest = vite.manifest_path();

    let source = std::fs::read(&manifest).map_err(|error| {
        format!("build the app's Vite assets before compiling the Worker: {error}")
    })?;
    let entries: BTreeMap<String, serde_json::Value> = serde_json::from_slice(&source)?;
    if !entries.contains_key(app) {
        return Err(format!("missing {app} in the Vite manifest").into());
    }

    let tags: BTreeMap<_, _> = entries
        .keys()
        .filter(|entry| entry.starts_with(pages))
        .map(|entry| (entry, vite.tags([app, entry])))
        .collect();
    let tags = BTreeMap::from([(app, tags)]);
    let version = vite
        .manifest_hash()
        .ok_or("the Vite manifest could not be loaded")?;
    std::fs::write(output, serde_json::to_vec(&tags)?)?;
    Ok(version)
}

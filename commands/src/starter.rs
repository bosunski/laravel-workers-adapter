use std::{fs, path::Path, process::Command};

use laravel::{Error, Result, console::Console};

const MIDDLEWARE: &str = "src/http/middleware/handle_inertia_requests.rs";

pub fn detected(root: &Path) -> bool {
    [
        "package-lock.json",
        "vite.config.ts",
        "resources/js/app.tsx",
        "database/migrations",
        MIDDLEWARE,
    ]
    .iter()
    .all(|path| root.join(path).exists())
}

pub fn configure(root: &Path, rev: &str, dry_run: bool, console: &mut Console) -> Result<()> {
    let vite = fs::read_to_string(root.join("vite.config.ts"))?;
    let middleware = fs::read_to_string(root.join(MIDDLEWARE))?;
    let package: serde_json::Value = serde_json::from_slice(&fs::read(root.join("package.json"))?)?;
    let mut edits = Vec::new();

    if !vite.contains("workersInertia(mode)") {
        let import = "import inertia from '@inertiajs/vite';";
        if vite.matches(import).count() != 1
            || vite.matches("export default defineConfig({").count() != 1
            || vite.matches("inertia(),").count() != 1
            || !vite.trim_end().ends_with("});")
        {
            return Err(Error::msg(
                "Custom vite.config.ts: configure workersInertia(mode) before running setup. See the Inertia SSR section of the adapter README.",
            ));
        }
        let source = vite
            .trim_end()
            .trim_end_matches("});")
            .replace(
                import,
                "import { workersInertia } from 'laravel-workers-vite';",
            )
            .replace(
                "export default defineConfig({",
                "export default defineConfig(({ mode }) => ({",
            )
            .replace("inertia(),", "workersInertia(mode),");
        edits.push(("vite.config.ts", format!("{source}}}));\n")));
    }

    if !middleware.contains("laravel_workers::inertia_starter!()") {
        let header = "impl inertia::Middleware for HandleInertiaRequests {";
        if middleware.matches(header).count() != 1
            || ["fn configure(", "fn root_view(", "fn version("]
                .iter()
                .any(|hook| middleware.contains(hook))
        {
            return Err(Error::msg(
                "Custom Inertia middleware: integrate the Worker root view, asset version and SSR hooks before running setup. See the adapter README.",
            ));
        }
        edits.push((MIDDLEWARE, middleware.replace(header, &format!("{header}\n    #[cfg(target_arch = \"wasm32\")]\n    laravel_workers::inertia_starter!();\n"))));
    }

    if package
        .pointer("/dependencies/laravel-workers-vite")
        .is_none()
        && package
            .pointer("/devDependencies/laravel-workers-vite")
            .is_none()
    {
        console.line("Install laravel-workers-vite and update the npm lockfile");
        if !dry_run {
            let url = format!(
                "https://codeload.github.com/bosunski/laravel-workers-adapter/tar.gz/{rev}"
            );
            let status = Command::new("npm")
                .current_dir(root)
                .args(["install", "--save-dev", &url])
                .status()?;
            if !status.success() {
                return Err(Error::msg("npm could not install laravel-workers-vite."));
            }
        }
    }

    for (path, contents) in edits {
        console.line(format!("Configure {path}"));
        if !dry_run {
            fs::write(root.join(path), contents)?;
        }
    }
    Ok(())
}

pub fn link_database(root: &Path, dry_run: bool, console: &mut Console) -> Result<()> {
    let link = root.join("workers/database");
    if link.is_dir() {
        return Ok(());
    }
    console.line("Link workers/database to the application database directory");
    if !dry_run {
        #[cfg(unix)]
        std::os::unix::fs::symlink("../database", link)?;
        #[cfg(windows)]
        std::os::windows::fs::symlink_dir("../database", link)?;
    }
    Ok(())
}

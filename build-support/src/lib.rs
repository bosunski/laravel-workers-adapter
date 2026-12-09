#[cfg(feature = "broadcasting")]
pub mod broadcast;
#[cfg(feature = "entrypoint-build")]
pub mod entrypoint;
#[cfg(feature = "vite-build")]
pub mod vite;
#[cfg(feature = "workflows")]
pub mod workflow;

#[cfg(any(
    feature = "broadcasting",
    feature = "entrypoint-build",
    feature = "workflows"
))]
fn write_generated(path: &str, source: &str) -> std::io::Result<()> {
    println!("cargo::rerun-if-changed={path}");
    if std::fs::read_to_string(path).as_deref().ok() != Some(source) {
        std::fs::write(path, source)?;
    }
    Ok(())
}

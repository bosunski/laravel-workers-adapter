/// Write the adapter's WebSocket receiver factory for the Worker's JavaScript entry point.
/// `path` is relative to the Worker Cargo manifest.
pub fn write_receiver(path: &str) -> std::io::Result<()> {
    println!("cargo::rerun-if-changed={path}");
    let content = concat!(
        include_str!("broadcast_receiver.mjs"),
        "\nexport { broadcastReceiver };\n",
    );
    if std::fs::read_to_string(path).as_deref().ok() != Some(content) {
        std::fs::write(path, content)?;
    }
    Ok(())
}

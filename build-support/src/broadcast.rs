/// Write the adapter's WebSocket receiver factory for the Worker's JavaScript entry point.
/// `path` is relative to the Worker Cargo manifest.
pub fn write_receiver(path: &str) -> std::io::Result<()> {
    let content = concat!(
        include_str!("templates/broadcast_receiver.mjs"),
        "\nexport { broadcastReceiver };\n",
    );
    super::write_generated(path, content)
}

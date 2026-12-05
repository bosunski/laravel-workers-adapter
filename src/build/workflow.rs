/// Write the adapter's Workflow class factory for the Worker's JavaScript entry point.
/// `path` is relative to the Worker Cargo manifest.
pub fn write_entrypoint(path: &str) -> std::io::Result<()> {
    let content = concat!(
        include_str!("templates/workflow_entrypoint.mjs"),
        "\nexport { workflowEntrypoint };\n",
    );
    super::write_generated(path, content)
}

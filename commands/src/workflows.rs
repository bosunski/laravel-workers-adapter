use std::collections::HashSet;
use std::fmt::Write;

use laravel::{Error, Result};
use serde_json::{Value, json};

struct Workflow<'a> {
    path: &'a str,
    class: &'a str,
    name: String,
}

pub(super) struct Declarations<'a>(Vec<Workflow<'a>>);

impl<'a> Declarations<'a> {
    pub fn parse(paths: &'a [String], worker: &str, broadcasting: bool) -> Result<Self> {
        let mut names = HashSet::new();
        if broadcasting {
            names.extend(["live".to_owned(), "laravelbroadcastchannel".to_owned()]);
        }
        let mut declarations = Vec::new();
        for path in paths {
            let mut parts = path.split("::");
            let valid = parts.next() == Some("crate")
                && parts.clone().all(|part| {
                    let mut bytes = part.bytes();
                    bytes
                        .next()
                        .is_some_and(|first| first.is_ascii_alphabetic() || first == b'_')
                        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
                });
            let class = parts.last().unwrap_or_default();
            if !valid || !class.starts_with(|first: char| first.is_ascii_uppercase()) {
                return Err(Error::msg(format!(
                    "Use a crate-relative workflow type, such as crate::workflows::Followup (got {path:?})."
                )));
            }
            let suffix = class.to_ascii_lowercase().replace('_', "-");
            let name = format!("{worker}-{suffix}");
            if name.len() > 64 {
                return Err(Error::msg(format!(
                    "Workflow name {name:?} exceeds 64 characters."
                )));
            }
            if !names.insert(suffix) {
                return Err(Error::msg(format!(
                    "Duplicate Worker class or binding: {class}"
                )));
            }
            declarations.push(Workflow { path, class, name });
        }
        Ok(Self(declarations))
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub fn bindings(&self) -> Value {
        let bindings = self.0.iter().map(|workflow| {
            json!({
                "binding": workflow.class,
                "class_name": workflow.class,
                "name": workflow.name,
            })
        });
        Value::Array(bindings.collect())
    }

    pub fn registration(&self) -> String {
        if self.is_empty() {
            return String::new();
        }
        let mut source = String::from(
            "\n    let app = app.with_routing(|routing, _| {\n        routing.routes(|route| {\n",
        );
        for Workflow { path, class, .. } in &self.0 {
            writeln!(
                source,
                "            laravel_workers::workflow::register_as::<{path}>(route, {class:?});"
            )
            .unwrap();
        }
        source.push_str("        });\n    });");
        source
    }

    pub fn build_step(&self, broadcasting: bool) -> String {
        let mut source = String::from(
            "    laravel_workers::entrypoint_build::Entrypoint::new(\"./build/worker/shim.mjs\")\n",
        );
        if broadcasting {
            source.push_str("        .rust_broadcast_receiver()\n");
        }
        for Workflow { class, .. } in &self.0 {
            writeln!(source, "        .workflow({class:?}, {class:?}, None)").unwrap();
        }
        source.push_str("        .write(\".entry.mjs\")?;\n");
        source
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_type_drives_the_binding_route_and_entrypoint() -> Result<()> {
        let paths = [
            "crate::jobs::Followup".to_owned(),
            "crate::Digest".to_owned(),
        ];
        let workflows = Declarations::parse(&paths, "my-app", true)?;
        assert_eq!(
            workflows.bindings(),
            json!([
                {"binding": "Followup", "class_name": "Followup", "name": "my-app-followup"},
                {"binding": "Digest", "class_name": "Digest", "name": "my-app-digest"},
            ])
        );
        let registration = workflows.registration();
        let build = workflows.build_step(true);
        assert!(build.contains(".rust_broadcast_receiver()"));
        for (path, class) in [
            ("crate::jobs::Followup", "Followup"),
            ("crate::Digest", "Digest"),
        ] {
            assert!(registration.contains(&format!("register_as::<{path}>(route, {class:?})")));
            assert!(build.contains(&format!(".workflow({class:?}, {class:?}, None)")));
        }
        Ok(())
    }

    #[test]
    fn rejects_conflicts_and_invalid_types_before_writing_files() {
        for paths in [
            vec!["crate::notifications::Send", "crate::reports::Send"],
            vec!["crate::LaravelBroadcastChannel"],
            vec!["crate::LIVE"],
            vec!["crate::jobs::"],
            vec!["crate::jobs::Send();"],
            vec!["jobs::Send"],
        ] {
            let paths = paths.into_iter().map(str::to_owned).collect::<Vec<_>>();
            assert!(Declarations::parse(&paths, "my-app", true).is_err());
        }
    }
}

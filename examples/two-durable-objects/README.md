# Two SQLite-backed Durable Object classes

[The Rust Worker](src/lib.rs) defines `IncidentTimeline` and `WorkspaceInbox`.
Each class serves Laravel routes over HTTP and exports typed RPC methods.
Both use one Laravel migration catalog with [connection-tagged migrations](migrations/).
Each object applies its own connection's migrations to its SQLite database.

[The JavaScript entry point](entry.mjs) exports both classes for
[Wrangler](wrangler.jsonc). The example uses no D1 binding.

## Run locally

With Rust 1.99, worker-build 0.9.0, Node.js 24, and Wrangler 4.170.0 installed, run
from this directory.

```sh
worker-build --release
wrangler dev --local --port 8795
```

From the same directory in another terminal, run the test.

```sh
node test.mjs
```

The test uses the same object name in both namespaces. It records a timeline
entry and marks an inbox message read through RPC, checks that marking it read
again returns `false`, then reads both counts through Laravel HTTP routes.

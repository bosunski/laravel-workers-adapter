# Two named Cloudflare Workflows

Laravel registers the follow-up and digest by name in [src/lib.rs](src/lib.rs).
Each Cloudflare class selects its Laravel workflow in [entry.mjs](entry.mjs).
Both share the same Worker fetch handler.

With Rust 1.99, worker-build 0.9.0, Node.js 24 and Wrangler installed, run from
this directory:

```sh
worker-build --release
wrangler dev --local --port 8795
```

In another terminal, run `node test.mjs`. The test starts both workflows,
verifies their different outputs, and checks that a direct HTTP request cannot
invoke a workflow handler.

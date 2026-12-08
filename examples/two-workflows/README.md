# Two named Cloudflare Workflows

Laravel registers the follow-up and digest by name in [src/lib.rs](src/lib.rs).
Each Cloudflare class selects its Laravel workflow in [entry.mjs](entry.mjs).
Both share the same Worker fetch handler.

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

The test exits successfully when both workflows return their expected outputs
and a direct HTTP request to a workflow handler returns 404.

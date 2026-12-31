#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

cargo fmt --all -- --check
cargo test --workspace --locked --all-features
cargo clippy --workspace --locked --all-features -- -D warnings
cargo clippy --locked --target wasm32-unknown-unknown --all-features -- -D warnings

run_worker_test() (
    cd "$1"
    local origin="http://127.0.0.1:$2"
    local scratch
    scratch=$(mktemp -d)
    local server_pid=
    cleanup() {
        if [[ -n "$server_pid" ]]; then
            kill "$server_pid" 2>/dev/null || true
            wait "$server_pid" 2>/dev/null || true
        fi
        rm -rf "$scratch"
    }
    trap cleanup EXIT

    worker-build --release
    wrangler dev --local --ip 127.0.0.1 --port "$2" --persist-to "$scratch/state" >"$scratch/wrangler.log" 2>&1 &
    server_pid=$!
    for ((attempt = 0; attempt < 45; attempt++)); do
        if curl --silent --max-time 1 --output /dev/null "$origin"; then
            if ! node test.mjs "$origin"; then
                cat "$scratch/wrangler.log"
                exit 1
            fi
            return
        fi
        if ! kill -0 "$server_pid" 2>/dev/null; then
            break
        fi
        sleep 1
    done

    cat "$scratch/wrangler.log"
    return 1
)

cargo test --manifest-path tests/fixtures/worker-d1/Cargo.toml --test native_migrations

cargo build --manifest-path tests/fixtures/worker-d1/Cargo.toml --example operator
run_worker_test tests/fixtures/worker-d1 8793
(
    cd tests/fixtures/worker-d1
    node logical.mjs "$(command -v wrangler)"
    node operator.mjs "$(command -v wrangler)"
)

run_worker_test tests/fixtures/worker-durable-objects 8794
run_worker_test tests/fixtures/worker-workflows 8795

(
    cd tests/fixtures/worker-broadcast
    worker-build --release
    node test.mjs "$(command -v wrangler)"
)

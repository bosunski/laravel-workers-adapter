# Compatibility and the framework fork

An application should be able to move between a native Laravel Rust server and
Cloudflare Workers with the same routes, models, and ordinary schema migrations.
Credentials, bindings, and deployment configuration belong to the host. Moving
existing production data is a separate operation.

## What goes where

| Owner | Responsibility | Example |
| --- | --- | --- |
| Framework fork | Laravel APIs and guarantees that apply across hosts | Select migrations by connection and record each migration atomically with its schema changes. |
| Workers adapter | Translate between Laravel and Cloudflare's runtime | Map a D1 binding to a Laravel connection and submit its batch through the Workers API. |
| Application | Domain decisions and deliberate use of host features | Decide that each incident has a timeline stored in a Durable Object. |

Start with the API a Laravel developer would already use. A migration written
with `tx.schema().create(...)` can run in a PostgreSQL transaction or in a D1
batch. If a migration reads a row and branches on the result, D1 cannot make
that decision inside the same batch. Report that limit before applying the
migration. Splitting it into two requests would change its rollback guarantee.

When an app chooses a Cloudflare-specific capability, keep that dependency
visible. For example, an app moving off Workers needs another implementation
for its Durable Object timeline. Its unrelated Laravel routes should still run.

## How we maintain the fork

We support one upstream Laravel Rust release line at a time. We own the
patches we ship, including fixes that upstream may never accept. For each
patch, record the upstream baseline, the behavior that requires the patch,
and a regression test. Propose generally useful changes upstream when
appropriate. When upstream provides equivalent behavior, run that test on
the upstream implementation before retiring the patch.

Publish the upstream Laravel version, exact fork revision, and adapter tag
together so an app can reproduce the tested combination.

## What counts as compatible

- **Application portability.** Exercise the same official starter on a native
  server and in local `workerd`. Verify an application request and the resulting
  database state on each target. The unchanged starter migrations have been
  exercised against PostgreSQL and D1.
- **Third-party packages.** Install a released, independently maintained package
  in a consuming app, register it through its documented Laravel API, and
  exercise its behavior on both targets. A successful build alone can miss a
  provider that never boots. Record the package version, features, and results.
  Packages that need a subprocess, native library, or persistent local
  filesystem need an explicit target-specific assessment.

The [release checks](RELEASING.md#verify-the-candidate) identify the automated
coverage. Testing an independently maintained package on both targets is still
a gap in that suite. Scope compatibility claims to the packages and behavior
actually exercised.

# Compatibility tenets

A Laravel Rust app deployed to Workers should still be able to run on a native
server. A change of host should mean configuring a database connection and
credentials. The app’s routes, models, and ordinary schema migrations should
carry over. Moving production data is a separate job.

## Keep the Laravel API

Start with the code a Laravel developer would write. A migration that creates
a table uses `tx.schema().create(...)` whether the database is PostgreSQL or
D1. The developer should be able to keep that migration when switching hosts.

Keep the guarantees behind the API, too. On D1, the adapter submits the schema
changes and the migration ledger entry in one batch so they succeed or fail
together. If a migration reads a row to decide what to write next, D1 cannot
make that decision inside the batch. Reject the migration before applying it
and explain which operation needs a native connection.

## Put the change where it belongs

Use an existing Laravel extension point when it can do the job. Mapping a D1
binding to a Laravel database connection belongs in the adapter. Deciding
which migrations belong to a named connection is a framework concern. A native
migration command needs to respect the same connection annotation as a Worker.

The application decides when to depend on Cloudflare. If an app stores each
incident’s timeline in a Durable Object, keep that choice in its timeline code.
Moving the app to a server then requires another timeline implementation.
Unrelated routes should continue to work.

## Maintain the fork we ship

We track one upstream Laravel Rust release line at a time. When the adapter
needs a framework change, we own that patch for as long as our users depend on
it. Record the upstream baseline, why the patch is needed, and a regression
test. Propose changes upstream when they would benefit other Laravel apps.
If upstream later implements the behavior, run the regression test against
that implementation before dropping the patch.

Publish the supported Laravel version, exact fork revision, and adapter tag
together. An app should be able to reproduce the combination we tested.

## What counts as compatible

Run the same official starter on a native server and in local `workerd`. Serve
a real request on each and inspect the resulting database state. For schema
migrations, run the same files on PostgreSQL and D1 and check what each applied.

For a third-party package, install a released version, register it the way its
documentation describes, and exercise the feature on each host. A service
provider can compile and still fail when Laravel boots it. A package that
starts a subprocess or writes to a persistent local filesystem needs a separate
assessment on Workers. Name the package version, features, and hosts actually
tested when claiming support.

The [release checks](RELEASING.md#verify-the-candidate) describe the automated
coverage. They do not yet exercise an independently maintained Laravel package
on both hosts.

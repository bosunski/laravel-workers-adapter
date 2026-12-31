import assert from 'node:assert/strict';
import test from 'node:test';

const origin = process.argv[2];

test('the D1 migration runs once and a failed batch rolls back', async () => {
    const expected = { batch_rejected: true, labels: 1, migrations: 1 };
    const first = await fetch(new URL('/api/labels', origin));
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), expected);

    const second = await fetch(new URL('/api/labels', origin));
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), expected);
});

test('Laravel rejects a missing CSRF token with the upstream 403 response', async () => {
    const response = await fetch(new URL('/guarded', origin), {
        method: 'POST',
        redirect: 'manual',
    });

    assert.equal(response.status, 403);
    assert.equal(response.headers.get('x-csrf-error'), 'token-mismatch');
});

test('registration, placement and routing preserve each shard boundary', async () => {
    const unknown = await fetch(new URL('/api/shards/expanded/acme', origin));
    assert.equal(unknown.status, 404);
    assert.equal(await unknown.text(), 'The D1 partition does not exist.');

    const failed = await operation('register-broken', 'DB_01');
    assert.equal(failed.status, 500);
    assert.match(await failed.text(), /Deliberately failed shard migration/);
    const unavailable = await operation('create', 'acme');
    assert.equal(unavailable.status, 409);
    assert.equal(await unavailable.text(), 'No registered D1 shard is available.');

    assert.equal((await operation('register', 'DB_01')).status, 204);
    const retries = await Promise.all([operation('create', 'acme'), operation('create', 'acme')]);
    assert.deepEqual(retries.map(response => response.status), [204, 204]);

    const acme = { key: 'shared-id', value: 'Acme' };
    const first = await writeLabel('/api/shards/initial/acme', acme.value);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), acme);

    assert.equal((await operation('register', 'DB_02')).status, 204);
    const alias = await operation('register', 'ALIAS');
    assert.equal(alias.status, 409);
    assert.equal(await alias.text(), 'The D1 shard identity does not match the directory.');

    const keys = ['beacon', 'cedar'];
    const claims = await Promise.all(keys.map(key => operation('create', key)));
    assert.deepEqual(claims.map(response => response.status).sort(), [204, 409]);
    const winner = keys[claims.findIndex(response => response.status === 204)];

    const missing = await fetch(new URL(`/api/shards/initial/${winner}`, origin));
    assert.equal(missing.status, 503);
    assert.equal(await missing.text(), 'The D1 shard binding is missing from this deployment.');

    const path = `/api/shards/expanded/${winner}`;
    const empty = await fetch(new URL(path, origin));
    assert.equal(empty.status, 200);
    assert.equal(await empty.json(), null);

    const otherLabel = { key: 'shared-id', value: winner };
    const second = await writeLabel(path, otherLabel.value);
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), otherLabel);

    const original = await fetch(new URL('/api/shards/expanded/acme', origin));
    assert.equal(original.status, 200);
    assert.deepEqual(await original.json(), acme);

    const isolated = await fetch(new URL(path, origin));
    assert.equal(isolated.status, 200);
    assert.deepEqual(await isolated.json(), otherLabel);
});

function operation(operation, key) {
    return fetch(new URL(`/test/${operation}/${key}`, origin), { method: 'POST' });
}

function writeLabel(path, value) {
    return fetch(new URL(path, origin), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(value),
    });
}

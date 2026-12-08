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

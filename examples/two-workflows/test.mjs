import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';

const origin = process.argv[2] ?? 'http://127.0.0.1:8795';

async function run(name, payload) {
    const url = new URL(`/runs/${name}/${crypto.randomUUID()}`, origin);
    const started = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });
    assert.equal(started.status, 201);

    for (let attempt = 0; attempt < 50; attempt += 1) {
        const response = await fetch(url);
        assert.equal(response.status, 200);
        const status = await response.json();
        if (status.status === 'complete') {
            return status.output;
        }
        assert.notEqual(status.status, 'errored', JSON.stringify(status.error));
        await setTimeout(200);
    }
    assert.fail(`${name} did not complete`);
}

const direct = await fetch(new URL('/_laravel/workflows/incidents.digest', origin), {
    method: 'POST',
});
assert.equal(direct.status, 404);

const [followup, digest] = await Promise.all([
    run('followup', { service: 'Checkout' }),
    run('digest', { incidents: 3 }),
]);
assert.equal(followup, 'Follow up with Checkout');
assert.equal(digest, '3 incidents in the digest');

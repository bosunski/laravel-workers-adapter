import assert from 'node:assert/strict';
import { on } from 'node:events';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import test, { after, before } from 'node:test';

// Use the same Wrangler installation as the release checks.
const { createTestHarness } = createRequire(realpathSync(process.argv[2]))('wrangler');
const origin = 'https://broadcast.example';
const presence = count => ({ event: 'room.presence', payload: { count } });
const report = except => ({ event: 'report.ready', channel: 'private-rooms.red', payload: { id: 42 }, except });

async function join(t, name) {
    const response = await server.fetch(origin + '/join', {
        headers: {
            Upgrade: 'websocket',
            Origin: origin,
            Authorization: 'Bearer ' + name + '-test-token',
            'X-Laravel-Workers-Socket-Id': 'spoofed',
        },
    });
    assert.equal(response.status, 101);
    const socket = response.webSocket;
    assert.ok(socket);
    const messages = on(socket, 'message', { signal: t.signal });
    t.after(() => messages.return());
    socket.accept();
    t.after(() => {
        if (socket.readyState === WebSocket.OPEN) {
            socket.close();
        }
    });

    return { socket, next: async () => JSON.parse((await messages.next()).value[0].data) };
}

const server = createTestHarness({ workers: [{ configPath: './wrangler.jsonc' }] });
after(() => server.close());
before(() => server.listen());

test('Laravel rejects a subscription without a room credential', async () => {
    const response = await server.fetch(origin + '/join', { headers: { Upgrade: 'websocket', Origin: origin } });
    assert.equal(response.status, 403, await response.text());
});

test('a valid credential cannot upgrade from another origin', async () => {
    const response = await server.fetch(origin + '/join', {
        headers: { Upgrade: 'websocket', Origin: 'https://other.example', Authorization: 'Bearer alice-test-token' },
    });
    assert.equal(response.status, 403);
});

test('the receiver publish endpoint stays internal', async () => {
    const response = await server.fetch(origin + '/broadcast', { method: 'POST' });
    assert.equal(response.status, 404);
});

test('authorized sockets retain their identity and receive broadcasts after eviction', { timeout: 30000 }, async t => {
    const alice = await join(t, 'alice');
    assert.deepEqual(await alice.next(), presence(1));
    const bob = await join(t, 'bob');
    assert.deepEqual(await alice.next(), presence(2));
    assert.deepEqual(await bob.next(), presence(2));

    const worker = server.getWorker('worker-broadcast');
    await worker.evictDurableObject('LIVE', { name: 'red', webSockets: 'hibernate' });

    const others = await server.fetch(origin + '/emit/others', { method: 'POST', headers: { Accept: 'application/json' } });
    assert.equal(others.status, 200, await others.text());
    assert.deepEqual(await bob.next(), report('1.1'));

    const all = await server.fetch(origin + '/emit/all', { method: 'POST', headers: { Accept: 'application/json' } });
    assert.equal(all.status, 200);
    assert.deepEqual(await alice.next(), report(null));
    assert.deepEqual(await bob.next(), report(null));

    bob.socket.close(1000, 'leaving');
    assert.deepEqual(await alice.next(), presence(1));
});

test('the broadcast Worker also runs its exported Laravel workflow', { timeout: 30000 }, async () => {
    const worker = server.getWorker('worker-broadcast');
    const env = await worker.getEnv();
    const id = crypto.randomUUID();

    const started = await server.fetch(origin + '/followup', { method: 'POST', headers: { 'X-Run-Id': id } });
    assert.equal(started.status, 200);
    const run = await env.LARAVEL_WORKFLOWS.get(id);
    const instance = await worker.introspectWorkflowInstance('LARAVEL_WORKFLOWS', id);
    await instance.waitForStatus('complete');

    const status = await run.status();
    assert.equal(status.output, 'Follow up with Checkout');
});

test('public requests cannot invoke the workflow registry', async () => {
    const response = await server.fetch(origin + '/_laravel/registered-workflow', {
        method: 'POST',
        body: JSON.stringify({ id: crypto.randomUUID(), timestamp: Date.now(), payload: {
            workflow: 'incidents.followup', input: { service: 'Checkout' },
        } }),
    });
    assert.equal(response.status, 404);
});

import assert from 'node:assert/strict';

const origin = process.argv[2] ?? 'http://127.0.0.1:8795';
const name = crypto.randomUUID();

const timeline = await fetch(`${origin}/timeline/${name}`, { method: 'POST' });
assert.equal(timeline.status, 200);

const initialInbox = await fetch(`${origin}/inbox/${name}`);
assert.equal(initialInbox.status, 200);
assert.equal(await initialInbox.text(), '0');

const markRead = await fetch(`${origin}/inbox/${name}`, { method: 'POST', body: 'message-1' });
assert.equal(markRead.status, 200);
assert.equal(await markRead.json(), true);

const repeat = await fetch(`${origin}/inbox/${name}`, { method: 'POST', body: 'message-1' });
assert.equal(repeat.status, 200);
assert.equal(await repeat.json(), false);

const inbox = await fetch(`${origin}/inbox/${name}`);
assert.equal(inbox.status, 200);
assert.equal(await inbox.text(), '1');

const savedTimeline = await fetch(`${origin}/timeline/${name}`);
assert.equal(savedTimeline.status, 200);
assert.equal(await savedTimeline.text(), '1');

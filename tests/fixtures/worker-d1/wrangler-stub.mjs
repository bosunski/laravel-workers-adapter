// A separate process exercises the operator's Wrangler argument and file
// boundary. It can only operate on the synthetic account in this fixture.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const [resource, action, name, ...options] = process.argv.slice(2);
const path = options.at(-1);
const config = JSON.parse(readFileSync(path, 'utf8'));
assert.equal(config.account_id, 'a'.repeat(32));
assert.equal(resource, 'd1');
assert.match(name, /^laravel-d1-[0-9a-f-]{36}$/);

const record = path + '.created';
if (action === 'create') {
    assert.deepEqual(options, ['--binding', 'DB_03', '--update-config', '--config', path]);
    const uuid = '00000000-0000-4000-8000-000000000005';
    writeFileSync(record, JSON.stringify({ name, uuid }), { flag: 'wx' });
    if (existsSync(path + '.interrupt')) {
        process.exit(1);
    }
    config.d1_databases = [{ binding: 'DB_03', database_name: name, database_id: uuid }];
    writeFileSync(path, JSON.stringify(config));
} else {
    assert.equal(action, 'info');
    assert.deepEqual(options, ['--json', '--config', path]);
    const database = JSON.parse(readFileSync(record, 'utf8'));
    assert.equal(database.name, name);
    console.log(JSON.stringify(database));
}

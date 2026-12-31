import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { maintain, validateConfig } from './d1/placements.mjs';

export function localQueries(env) {
    return async (binding, sql, ...params) => {
        const statement = env[binding].prepare(sql);
        const result = await statement.bind(...params).all();
        if (!result.success || !Array.isArray(result.results)) {
            throw new Error('D1 did not return a successful result');
        }
        return result.results;
    };
}

export function remoteQueries(config, account, token) {
    const topology = validateConfig(config.vars.D1_TABLE_SHARDS);
    if (!token || !/^[a-f0-9]{32}$/i.test(account) || account !== config.account_id) {
        throw new Error('Remote mode requires a matching account ID and CLOUDFLARE_API_TOKEN');
    }
    const ids = new Map();
    for (const binding of [topology.directory, ...topology.bindings]) {
        const matches = config.d1_databases.filter(item => item.binding === binding);
        const [item] = matches;
        if (matches.length !== 1 || item.remote !== true || item.preview_database_id !== undefined
            || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(item.database_id)) {
            throw new Error('Expected one explicit remote database ID per binding without preview IDs');
        }
        ids.set(binding, item.database_id.toLowerCase());
    }
    if (new Set(ids.values()).size !== ids.size) {
        throw new Error('D1 databases must be distinct');
    }

    return async (binding, sql, ...params) => {
        const id = ids.get(binding);
        if (!id) {
            throw new Error('Unknown D1 binding');
        }
        const url = `https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${id}/query`;
        const response = await fetch(url, {
            method: 'POST',
            redirect: 'error',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: JSON.stringify({ sql, params: params.map(String) }),
        });
        if (response.status === 429) {
            const seconds = Number(response.headers.get('retry-after')) || 300;
            throw new Error(`D1 API rate limit. Wait ${seconds} seconds, then check status before retrying`);
        }
        if (!response.ok) {
            throw new Error('D1 API HTTP failure ' + response.status);
        }
        const body = await response.json().catch(() => {
            throw new Error('D1 API returned invalid JSON');
        });
        if (body.success !== true || !Array.isArray(body.errors) || body.errors.length !== 0
            || !Array.isArray(body.result) || body.result.length !== 1) {
            throw new Error('D1 API rejected the query');
        }
        const [result] = body.result;
        if (result?.success !== true || result.error || result.errors?.length || !Array.isArray(result.results)) {
            throw new Error('D1 statement failed');
        }
        return result.results;
    };
}

async function main() {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            config: { type: 'string' },
            local: { type: 'boolean' },
            remote: { type: 'boolean' },
            account: { type: 'string' },
            generation: { type: 'string' },
            wrangler: { type: 'string' },
            'persist-to': { type: 'string' },
            steps: { type: 'string', default: '500' },
        },
    });
    if (positionals.length !== 1 || !values.config || Boolean(values.local) === Boolean(values.remote)) {
        throw new Error('Choose preflight, status, verify or recover, --config, and exactly one of --local or --remote');
    }
    const configPath = resolve(values.config);
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    const topology = validateConfig(config.vars.D1_TABLE_SHARDS);
    const [action] = positionals;
    const steps = Number(values.steps);
    if (values.remote) {
        if (values.wrangler || values['persist-to']) {
            throw new Error('Local options are not valid in remote mode');
        }
        const query = remoteQueries(config, values.account, process.env.CLOUDFLARE_API_TOKEN);
        return maintain(query, topology, action, steps, values.generation);
    }

    if (!values.wrangler || !values['persist-to'] || values.account
        || config.d1_databases.some(item => item.remote || item.preview_database_id)) {
        throw new Error('Use --wrangler and --persist-to with local bindings only');
    }
    const { getPlatformProxy } = createRequire(realpathSync(values.wrangler))('wrangler');
    const proxy = await getPlatformProxy({
        configPath,
        remoteBindings: false,
        persist: { path: resolve(values['persist-to']) },
    });
    try {
        return await maintain(localQueries(proxy.env), topology, action, steps, values.generation);
    } finally {
        await proxy.dispose();
    }
}

if (import.meta.main) {
    main().then(result => console.log(JSON.stringify(result))).catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}

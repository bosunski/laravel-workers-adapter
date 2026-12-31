import FixtureWorker from './build/worker/shim.mjs';

function member(target, property) {
    const value = Reflect.get(target, property);
    if (property !== 'constructor' && typeof value === 'function') {
        return value.bind(target);
    }
    return value;
}

// Keep workerd's real prepared statements, bindings and results. Record only
// the application reads, excluding schema and placement metadata.
function traceStatement(statement, sql, binding, queries) {
    return new Proxy(statement, {
        get(target, property) {
            if (property === 'bind') {
                return (...values) => traceStatement(target.bind(...values), sql, binding, queries);
            }
            if (property === 'raw') {
                return async options => {
                    const result = await target.raw(options);
                    const rows = result.length - Number(Boolean(options?.columnNames));
                    const payload = sql.match(/FROM \((select .*?)\) AS data\) AS payload/s);
                    queries.push({ binding, sql: payload?.[1] ?? sql, statement: sql, rows });
                    return result;
                };
            }
            return member(target, property);
        },
    });
}

function traceDatabase(database, binding, queries) {
    return new Proxy(database, {
        get(target, property) {
            if (property === 'prepare') {
                return sql => {
                    const statement = target.prepare(sql);
                    if (sql.includes(' from `incidents`')) {
                        return traceStatement(statement, sql, binding, queries);
                    }
                    return statement;
                };
            }
            return member(target, property);
        },
    });
}

export default {
    async fetch(request, env, ctx) {
        const queries = [];
        const bindings = { ...env };
        for (const name of env.D1_TABLE_SHARDS.bindings) {
            bindings[name] = traceDatabase(env[name], name, queries);
        }

        const response = await new FixtureWorker(ctx, bindings).fetch(request);
        if (!response.ok) {
            return response;
        }
        return Response.json({ data: await response.json(), queries });
    },
};

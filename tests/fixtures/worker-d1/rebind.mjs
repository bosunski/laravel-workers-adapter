import FixtureWorker from './build/worker/shim.mjs';

// Exercise binding-only deployments without replacing the compiled Worker.
export default {
    fetch(request, env, ctx) {
        const overrides = {};
        const topology = request.headers.get('x-test-topology');
        if (topology) {
            overrides.D1_TABLE_SHARDS = JSON.parse(topology);
        }
        for (const name of ['DB', 'DIRECTORY', 'DB_01']) {
            const replacement = request.headers.get('x-test-' + name);
            if (replacement) {
                overrides[name] = env[replacement];
            }
        }
        return new FixtureWorker(ctx, { ...env, ...overrides }).fetch(request);
    },
};

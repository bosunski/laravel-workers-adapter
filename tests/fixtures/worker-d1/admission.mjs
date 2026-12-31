// Local workerd experiment only. Admission and close serialize on the
// directory database. No request waits after entering the application.
export async function serveDuringMove(env, stats, dispatch, observe) {
    const { token, spare } = env.TEST_BUCKET_MOVE;
    const topology = env.D1_TABLE_SHARDS;
    if (topology.prepared || topology.totals?.install || topology.routing !== 'buckets-v1'
        || topology.bindings.includes(spare) || !env[spare]) {
        throw new Error('Unsupported coordinated layout');
    }

    const id = crypto.randomUUID();
    const directory = env.DIRECTORY;
    const enter = directory.prepare(`INSERT INTO _fixture_requests (id, phase)
        SELECT ?1, phase FROM _fixture_move WHERE token = ?2 AND spare = ?3
          AND phase IN ('copying', 'active') RETURNING phase`).bind(id, token, spare);
    const started = Date.now();
    const deadline = started + 15000;
    stats.waits = 0;
    for (let attempt = 0; attempt < 150 && Date.now() <= deadline; attempt++) {
        const phase = await enter.first('phase');
        if (phase) {
            try {
                stats.admissionMs = Date.now() - started;
                await observe?.('admitted');
                if (phase === 'active') {
                    env.D1_TABLE_SHARDS = { ...topology, bindings: [...topology.bindings, spare] };
                }
                return await dispatch();
            } finally {
                await directory.prepare('DELETE FROM _fixture_requests WHERE id = ?').bind(id).run();
            }
        }
        stats.waits++;
        if (stats.waits === 1) {
            await observe?.('waiting');
        }
        await scheduler.wait(100);
    }
    return Response.json(stats, { status: 503 });
}

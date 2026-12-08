import Worker from './build/worker/shim.mjs';
import { workflowEntrypoint } from './.workflow.mjs';

export const Followup = workflowEntrypoint(Worker, {
    workflow: 'incidents.followup',
    runId: (payload) => payload.id,
});

export const SendIncidentDigest = workflowEntrypoint(Worker, {
    workflow: 'incidents.digest',
    runId: (payload) => payload.id,
});

export default class ExampleWorker extends Worker {
    async fetch(request) {
        const [, prefix, name, id] = new URL(request.url).pathname.split('/');
        const workflows = new Map([
            ['followup', this.env.FOLLOWUP],
            ['digest', this.env.DIGEST],
        ]);
        const workflow = workflows.get(name);
        if (prefix !== 'runs' || !workflow || !id) {
            return super.fetch(request);
        }
        if (request.method === 'POST') {
            await workflow.create({ id, params: { id, ...await request.json() } });
            return new Response(null, { status: 201 });
        }
        const instance = await workflow.get(id);
        return Response.json(await instance.status());
    }
}

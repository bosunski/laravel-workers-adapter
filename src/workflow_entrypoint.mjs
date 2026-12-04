import { WorkflowEntrypoint } from 'cloudflare:workers';

export function workflowEntrypoint(Worker) {
    return class extends WorkflowEntrypoint {
        async run(event, step) {
            const runStep = (name, options, work) => step.do(name, options, ({ attempt }) => work(attempt));
            const waitForEvent = async (type, timeout) => {
                const signal = await step.waitForEvent(type, { type, timeout });
                return JSON.stringify(signal.payload);
            };
            const worker = new Worker(this.ctx, {
                ...this.env,
                __laravelWorkflowStep: runStep,
                __laravelWorkflowWait: waitForEvent,
            });
            const response = await worker.fetch(new Request('https://workflow.internal/', {
                method: 'POST',
                body: JSON.stringify({
                    id: event.instanceId,
                    timestamp: event.timestamp.valueOf(),
                    payload: event.payload,
                }),
            }));
            if (!response.ok) {
                throw new Error(await response.text());
            }
        }
    };
}

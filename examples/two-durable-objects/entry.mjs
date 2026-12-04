import Worker, {
    IncidentTimeline as RustIncidentTimeline,
    WorkspaceInbox as RustWorkspaceInbox,
} from './build/worker/shim.mjs';

export const IncidentTimeline = RustIncidentTimeline.exposeClass(RustIncidentTimeline);
export const WorkspaceInbox = RustWorkspaceInbox.exposeClass(RustWorkspaceInbox);
export default Worker;

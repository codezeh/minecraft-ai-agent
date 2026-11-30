/** panel job 的本地（本机 mindserver）实现。 */

import { getJobRuntime } from './runtime.js';
import { forwardJobRequest } from './forward.js';
import { jobWireFrame } from './wire.js';

function targetOf(runtime, agentName) {
    const name = typeof runtime.knownAgent === 'function' ? runtime.knownAgent(agentName) : null;
    if (!name) return { kind: 'unknown_agent' };
    const target = runtime.connections?.[name];
    if (!target?.socket) return { kind: 'agent_offline' };
    return { kind: 'ok', name, target };
}

function forward(agentName, event, payload) {
    const runtime = getJobRuntime();
    const resolved = targetOf(runtime, agentName);
    if (resolved.kind !== 'ok') return Promise.resolve(resolved);
    return forwardJobRequest({
        target: resolved.target,
        event,
        payload,
        timeoutMs: runtime.requestTimeoutMs,
    });
}

export function createLocalJobImpl() {
    return {
        listJobs({ agentName, limit }) {
            return forward(agentName, 'job:list', { limit });
        },
        stopJob({ agentName, jobId }) {
            return forward(agentName, 'job:stop', { jobId });
        },
        retryJob({ agentName, jobId }) {
            return forward(agentName, 'job:retry', { jobId });
        },
        publishState({ agentName, view }) {
            const runtime = getJobRuntime();
            const name = typeof runtime.knownAgent === 'function' ? runtime.knownAgent(agentName) : null;
            if (!name) return { kind: 'dropped' };
            const frame = jobWireFrame(view);
            if (!frame) return { kind: 'dropped' };
            return { kind: 'frame', agentName: name, frame };
        },
    };
}

export default createLocalJobImpl;

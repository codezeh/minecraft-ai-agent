/**
 * 本地 agent 生命周期逻辑。
 *
 * controller 保留 idempotentHandler、限流、角色和 knownAgent 校验；
 * 这里只执行 supervisor/连接表上的动作，并如实返回结构化结果。
 */

export function createLocalAgentControlImpl(deps = {}) {
    const {
        supervisor,
        connections = {},
        forgetAgentConn = () => {},
        statusUpdate = () => {},
        codes = {},
    } = deps;

    return {
        async start({ name }) {
            const r = await supervisor.startAgent(name);
            statusUpdate();
            if (r && r.started === false) {
                if (r.reason === 'not-found') {
                    return { ok: false, code: codes.UNKNOWN_AGENT, reason: r.reason, exited: r.exited };
                }
                return {
                    ok: false,
                    code: codes.ALREADY_RUNNING,
                    reason: r.reason ?? 'started=false',
                    exited: r.exited,
                };
            }
            return { ok: true, started: true, changed: true };
        },

        stop({ name }) {
            supervisor.stopAgent(name);
            statusUpdate();
            return { ok: true, changed: true };
        },

        restart({ name }) {
            const target = connections?.[name];
            if (!target?.socket) return { ok: false, code: codes.NOT_RUNNING };
            target.socket.emit('restart-agent');
            return { ok: true };
        },

        async destroy({ name }) {
            const r = await supervisor.destroyAgent(name);
            if (!r?.ok) {
                return { ok: false, code: codes.NOT_RUNNING, reason: r?.reason ?? 'unknown' };
            }
            forgetAgentConn(name);
            statusUpdate();
            return {
                ok: true,
                destroyed: true,
                reason: r.reason ?? 'unknown',
                escalated: r.escalated === true,
            };
        },
    };
}

export default createLocalAgentControlImpl;

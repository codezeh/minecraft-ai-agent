/**
 * identity 域的 controller（协议适配层）。
 *
 * 负责事件：`identity-status`、`identity-issue-code`、`identity-bind-player`、
 * `identity-unbind`、`identity-recovery-issue`、`identity-recovery-revoke`、
 * `identity-avatar-relink`。
 *
 * 本层只做位置参数归一、面板/agent 归属、限流、callback 适配和既有 wire 组装；
 * 文件路径、锁/CAS、人表与身份表的联动全部由 identity service/logic 承担。
 */

export function registerIdentityController(socket, deps) {
    const { identityService, isPanelConnection, knownAgent, sourceIpOf, takeToken } = deps;
    const contextOf = () => ({ sourceIp: sourceIpOf(socket) });

    socket.on('identity-status', (agentName, callback) => {
        const cb = typeof callback === 'function' ? callback : () => { };
        if (!isPanelConnection()) {
            console.warn('[mindserver] 拒绝 identity-status：只允许面板连接（agent 通道不能签发/查看/解绑身份）');
            cb({ ok: false, reason: 'panel_only' }); return;
        }
        const name = knownAgent(agentName);
        if (!name) { cb({ ok: false, reason: 'unknown_agent' }); return; }
        if (!takeToken(socket, 'identity-status', 30, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
        try {
            cb(identityService.status({ agentName: name }));
        } catch (e) {
            cb({ ok: false, reason: String(e?.message ?? e) });
        }
    });

    socket.on('identity-issue-code', (agentName, callback) => {
        const cb = typeof callback === 'function' ? callback : () => { };
        if (!isPanelConnection()) {
            console.warn('[mindserver] 拒绝 identity-issue-code：只允许面板连接（agent 通道不能签发/查看/解绑身份）');
            cb({ ok: false, reason: 'panel_only' }); return;
        }
        const name = knownAgent(agentName);
        if (!name) { cb({ ok: false, reason: 'unknown_agent' }); return; }
        if (!takeToken(socket, 'identity-issue-code', 5, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
        try {
            cb(identityService.issueBindingCode(
                { agentName: name, sessionId: socket.id ?? null },
                contextOf(),
            ));
        } catch (e) {
            cb({ ok: false, reason: String(e?.message ?? e) });
        }
    });

    socket.on('identity-bind-player', (agentName, who, callback) => {
        if (typeof who === 'function') { callback = who; who = {}; }
        const cb = typeof callback === 'function' ? callback : () => { };
        if (!isPanelConnection()) {
            console.warn('[mindserver] 拒绝 identity-bind-player：只允许面板连接');
            cb({ ok: false, reason: 'panel_only' }); return;
        }
        const name = knownAgent(agentName);
        if (!name) { cb({ ok: false, reason: 'unknown_agent' }); return; }
        if (!takeToken(socket, 'identity-bind-player', 10, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
        try {
            cb(identityService.bindPlayer({
                agentName: name,
                playerName: typeof who?.name === 'string' ? who.name.trim() : '',
                uuid: typeof who?.uuid === 'string' && who.uuid ? who.uuid : null,
                level: typeof who?.level === 'string' && who.level ? who.level : 'owner',
            }, contextOf()));
        } catch (e) {
            cb({ ok: false, reason: String(e?.message ?? e) });
        }
    });

    socket.on('identity-unbind', (agentName, who, callback) => {
        if (typeof who === 'function') { callback = who; who = {}; }
        const cb = typeof callback === 'function' ? callback : () => { };
        if (!isPanelConnection()) {
            console.warn('[mindserver] 拒绝 identity-unbind：只允许面板连接（agent 通道不能签发/查看/解绑身份）');
            cb({ ok: false, reason: 'panel_only' }); return;
        }
        const name = knownAgent(agentName);
        if (!name) { cb({ ok: false, reason: 'unknown_agent' }); return; }
        if (!takeToken(socket, 'identity-unbind', 10, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
        try {
            cb(identityService.unbind({
                agentName: name,
                uuid: typeof who?.uuid === 'string' ? who.uuid : null,
                name: typeof who?.name === 'string' ? who.name : null,
            }, contextOf()));
        } catch (e) {
            cb({ ok: false, reason: String(e?.message ?? e) });
        }
    });

    socket.on('identity-recovery-issue', (personId, callback) => {
        const cb = typeof callback === 'function' ? callback : () => { };
        if (!isPanelConnection()) {
            console.warn('[mindserver] 拒绝 identity-recovery-issue：只允许面板连接');
            cb({ ok: false, reason: 'panel_only' }); return;
        }
        if (!takeToken(socket, 'identity-recovery-issue', 5, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
        try {
            cb(identityService.issueRecoveryCode({ personId }, contextOf()));
        } catch (e) {
            cb({ ok: false, reason: String(e?.message ?? e) });
        }
    });

    socket.on('identity-recovery-revoke', (personId, callback) => {
        const cb = typeof callback === 'function' ? callback : () => { };
        if (!isPanelConnection()) {
            console.warn('[mindserver] 拒绝 identity-recovery-revoke：只允许面板连接');
            cb({ ok: false, reason: 'panel_only' }); return;
        }
        if (!takeToken(socket, 'identity-recovery-revoke', 10, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
        try {
            cb(identityService.revokeRecoveryCodes({ personId }, contextOf()));
        } catch (e) {
            cb({ ok: false, reason: String(e?.message ?? e) });
        }
    });

    socket.on('identity-avatar-relink', (agentName, personId, callback) => {
        if (typeof personId === 'function') { callback = personId; personId = null; }
        const cb = typeof callback === 'function' ? callback : () => { };
        if (!isPanelConnection()) {
            console.warn('[mindserver] 拒绝 identity-avatar-relink：只允许面板连接');
            cb({ ok: false, reason: 'panel_only' }); return;
        }
        const name = knownAgent(agentName);
        if (!name) { cb({ ok: false, reason: 'unknown_agent' }); return; }
        if (!takeToken(socket, 'identity-avatar-relink', 10, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
        try {
            cb(identityService.relinkAvatar({ agentName: name, personId }, contextOf()));
        } catch (e) {
            cb({ ok: false, reason: String(e?.message ?? e) });
        }
    });
}

export default registerIdentityController;
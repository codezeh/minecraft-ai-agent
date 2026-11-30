/**
 * relay 域的 **controller**（协议适配层）。
 *
 * ── 这一层放什么 ──────────────────────────────────────────────────────
 * 协议（socket 事件）进来 → 解析/校验 → 调能力 → 组装回执。**不写业务**。
 *
 * ── 本文件在 P1 阶段的真实状态（诚实说明）─────────────────────────────
 * P1 是 **move-only**：下面这些处理器是**从 `mindcraft/mindserver.js` 的
 * `io.on('connection')` 里整段搬来的，一个字符都没改**（含注释与缩进）。
 * 业务逻辑**尚未**下沉到 service/logic —— 那属于 P2/P3。
 * 所以"只做协议适配"是**这一层的目标与边界**，不是它今天已经达到的水平。
 *
 * ── 为什么外面套一个裸块 `{ … }` ─────────────────────────────────────
 * 原代码在 `io.on('connection')` 里是 8 空格缩进。裸块让搬过来的正文
 * **保持原缩进**，这样 `sha256` 可以与拆分前逐字节比对（见台账
 * `docs/audit-r11/fix-probe-rest.md` 的「P1 controller 拆分」小节）。
 * 不要"顺手"把它缩进到 4 空格 —— 那会让等价性证明失效。
 *
 * ── 依赖怎么来的 ──────────────────────────────────────────────────────
 * 历史目录（`src/mindcraft/**`）**不许**被 controller import（eslint
 * `no-restricted-imports` + ADR-0002）。所以本文件**不 import 任何业务实现**：
 * 需要的名字由装配点 `mindserver.js` 通过 `deps` 注入。
 * 这样这一层天然可以在离线单测里用假 deps 驱动。
 *
 * 负责的事件：`request-map`、`request-terrain`、`get-events`、`clear-events`、`get-task-state`、`get-memory`
 */

import { terrain } from '../service/terrain.js';

export function createMapRelayRegistrar(host) {
    const {
        CONTROL_CODE, RESPONSE_OUTBOUND_VALIDATE, ROLE_PANEL, agent_connections, parseEvent,
        parseEventResponse, socketRole,
    } = host;

    // ⚠️ 以下是从 mindserver.js **原样搬来**的正文（move-only）。
    //    裸块 + 原缩进 = 逐字节可对比，别改。
    {
        /** ★ R4 S2#10：已经注册过 relay 的 socket（WeakSet：socket 断开即自然回收，不需要清理表）。 */
        const relayedSockets = new WeakSet();

// 前端按需请求某只 bot 的地图（低频，不进每秒的 state-update）
function registerMapRelay(socket) {
    if (!socket) return false;
    // ★ S-3 收尾：`request-*` 是**面板侧**的入口（agent 自己走 get-map/get-terrain）。
    //   原来任何连上的 socket 都注册这几条 ⇒ agent 也能读全图/地形。
    //   现在非面板直接不注册：agent 连接连 handler 都没有，谈不上"过不过门"。
    if (socketRole(socket) !== ROLE_PANEL) {
        console.warn(`[mindserver] 跳过 map relay 注册：非面板连接（角色=${socketRole(socket) ?? 'unknown'}）`);
        return false;
    }
    // ★ R4 S2#10：每个 socket 只注册一次。`socket.on` 是**追加**语义，
    //   重复调用会把 request-map/request-terrain/诊断 relay 注册成多份 ⇒
    //   一次请求变成 N 次 `agent.socket.emit`（重复扫库/重复拉地形）。
    if (relayedSockets.has(socket)) return false;
    relayedSockets.add(socket);
    socket.on('request-map', async (agentName, opts, callback) => {
        if (typeof opts === 'function') { callback = opts; opts = {}; }
        const agent = agent_connections[agentName];
        if (!agent || !agent.in_game) {
            callback({ ok: false, reason: 'agent_not_in_game' });
            return;
        }
        try {
            const map = await new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('map timeout')), 8000);
                agent.socket.emit('get-map', opts || {}, (m) => { clearTimeout(timer); resolve(m); });
            });
            callback(map);
        } catch (e) {
            callback({ ok: false, reason: String(e && e.message || e) });
        }
    });

    // 3D 地形按需拉取（terrain3d.db 要扫库，给足超时；同样不进每秒 state-update）
    socket.on('request-terrain', async (agentName, opts, callback) => {
        if (typeof opts === 'function') { callback = opts; opts = {}; }
        // ★ t33：入参先过契约（`src/api/terrain.js` 的 TerrainRequest）。
        //   失败回**可读原因**并沿用既有的 BAD_REQUEST 协议码（不新造码）——
        //   面板 `refreshTerrain()` 会把 `reason` 直接显示出来。
        const checked = parseEvent('request-terrain', opts ?? {});
        if (!checked.ok) {
            console.warn(`[mindserver] 拒绝 request-terrain：${checked.reason}`);
            callback({ ok: false, code: CONTROL_CODE.BAD_REQUEST, reason: checked.reason });
            return;
        }
        try {
            const out = await terrain.requestTerrain({ agentName, opts: checked.data });
            if (out?.kind === 'unknown_agent' || out?.kind === 'agent_offline') {
                callback({ ok: false, reason: 'agent_not_in_game' });
                return;
            }
            if (out?.kind === 'timeout') {
                callback({ ok: false, reason: 'terrain timeout' });
                return;
            }
            if (out?.kind === 'emit_error') {
                callback({ ok: false, reason: out.detail || 'terrain emit error' });
                return;
            }
            if (out?.kind !== 'ack') {
                callback({ ok: false, reason: `terrain service returned ${out?.kind ?? 'unknown'}` });
                return;
            }
            const terrainResult = out.ack;
            // ★ t33：应答形状只在开发模式/开关打开时校验，照发不拦。
            if (RESPONSE_OUTBOUND_VALIDATE) {
                const shape = parseEventResponse('request-terrain', terrainResult);
                if (!shape.ok) {
                    console.warn(`[mindserver][dev] request-terrain 应答与契约不一致（已照发，仅告警）：${shape.reason}`);
                }
            }
            callback(terrainResult);
        } catch (e) {
            callback({ ok: false, reason: String(e && e.message || e) });
        }
    });

    // 诊断面板：事件流 / 任务状态 / 记忆（都是按需 ack，不进 1 Hz 状态流）
    const diagRelay = (event, timeoutMs, buildArgs) => {
        socket.on(event, async (agentName, ...rest) => {
            // 最后一个参数是 ack 回调
            const callback = typeof rest[rest.length - 1] === 'function' ? rest.pop() : () => { };
            const agent = agent_connections[agentName];
            if (!agent || !agent.in_game) {
                callback({ ok: false, reason: 'agent_not_in_game' });
                return;
            }
            try {
                const payload = await new Promise((resolve, reject) => {
                    const timer = setTimeout(() => reject(new Error(event + ' timeout')), timeoutMs);
                    agent.socket.emit(event, ...buildArgs(rest), (r) => { clearTimeout(timer); resolve(r); });
                });
                callback(payload);
            } catch (e) {
                callback({ ok: false, reason: String(e && e.message || e) });
            }
        });
    };

    diagRelay('get-events', 8000, (rest) => [rest[0] ?? 0]);   // (sinceSeq)
    diagRelay('clear-events', 8000, () => []);                 // ()
    diagRelay('get-task-state', 15000, () => []);              // ()
    diagRelay('get-memory', 8000, () => []);                   // ()
    return true;
}
        return registerMapRelay;
    }
}

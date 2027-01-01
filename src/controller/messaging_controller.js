/**
 * messaging 域的 **controller**（协议适配层）。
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
 * 负责的事件：`send-message`、`bot-output`、`get-output`、`agent-event`
 */

export function registerMessagingController(socket, deps) {
    const {
        CONTROL_CODE, ackFn, botOutputBuffers, deliverSendMessage, io, isAgentIdentity, knownAgent,
        pushBotOutput, takeToken, agentNameOfSocket,
    } = deps;

    const currentSource = (claimedName) => {
        if (!isAgentIdentity(socket)) return null;
        const name = typeof agentNameOfSocket === 'function' ? agentNameOfSocket(socket) : null;
        return name && name === claimedName && knownAgent(name) ? name : null;
    };

    // ⚠️ 以下整段从 mindserver.js 的 `io.on('connection')` 内**原样搬来**（连缩进都没动）。
    //    外层这个裸块就是为了保住原缩进 ⇒ 与拆分前逐字节可比。
    {
		socket.on('send-message', (agentName, data, callback) => {
			// ★★★ P1-1：`from` 决定目标 bot 上的权限等级（owner 专属命令）⇒ **只有面板**能投递；
			//   agent 凭据一律 PANEL_ONLY。实现在模块级 deliverSendMessage（离线单测直接驱动它）。
			deliverSendMessage(socket, agentName, data, ackFn(callback));
		});

        socket.on('bot-output', (agentName, message) => {
            // ★ F-WEB-101（2026-11-06）：过去这里原样 io.emit 转发，不校验发送方 ⇒
            // 任何持 token 的面板客户端都能伪造"某个 bot 说了某句话"，把排障日志污染成假象。
            // 只有 **agent 自己的连接** 有权发这两类事件：agent 走 `auth:{token}`（见 mindserver_proxy），
            // 面板走 HttpOnly cookie（web/src/api/socket.ts 不带 auth payload）⇒ 两者可区分。
            if (!currentSource(agentName)) {
                console.warn(`[mindserver] 丢弃伪造的 bot-output：连接未以 agent 身份（auth.token）互联，声称 agent=${JSON.stringify(agentName)}`);
                return;
            }
            // 落一份进环形缓冲：面板后接上时用 get-output?since= 补历史，不看漏已经刷过去的行。
            // 只给已注册的 agent 建缓冲 —— 否则任意 agentName 都能新增一个键，缓冲"有界"就形同虚设。
            const bufName = currentSource(agentName);
            pushBotOutput(bufName, message);
            io.emit('bot-output', agentName, message);
        });

        // 面板重连/切换后补拉某只 bot 的输出（有界缓冲，见 BOT_OUTPUT_LIMIT）。
        socket.on('get-output', (payload, callback) => {
            const ack = ackFn(callback);
            const wanted = typeof payload === 'string' ? payload : payload?.agent;
            const since = Number(payload?.since) || 0;
            const name = knownAgent(wanted);
            if (!name) { ack({ ok: false, code: CONTROL_CODE.UNKNOWN_AGENT }); return; }
            if (!takeToken(socket, 'get-output', 60, 60000)) {
                ack({ ok: false, code: CONTROL_CODE.RATE_LIMITED, retryAfterMs: 1000 });
                return;
            }
            const buf = botOutputBuffers.get(name);
            const entries = buf ? buf.entries.filter((e) => e.seq > since) : [];
            ack({ ok: true, entries, latest: buf ? buf.nextSeq - 1 : 0 });
        });

        // agent 进程把结构化事件推上来 → 广播给所有面板（诊断页的事件流）
        socket.on('agent-event', (agentName, e) => {
            // ★ F-WEB-101：同 bot-output —— 只有 agent 自己的连接能发结构化事件，
            // 否则面板客户端可以伪造"挖矿失败/离线/单子卡住"这类诊断事件，误导排障。
            if (!currentSource(agentName)) {
                console.warn(`[mindserver] 丢弃伪造的 agent-event：连接未以 agent 身份互联，声称 agent=${JSON.stringify(agentName)}`);
                return;
            }
            io.emit('agent-event', agentName, e);
        });
    }
}

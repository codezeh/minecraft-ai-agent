/**
 * channel 域的 **controller**（协议适配层）。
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
 * 负责的事件：`connect-agent-process`、`login-agent`、`disconnect`、`chat-message`
 */

export function registerChannelController(socket, deps) {
    const {
        agent_connections, agent_listeners, agentsStatusUpdate, claimAgentChannel, codesFileOf,
        credentialAgent, isAgentIdentity, knownAgent, mutateStoreFile, removeListener, revokeSessionCodes,
        sanitizeChatRelayPayload, takeToken, tokenFromSocket,
    } = deps;

    let curAgentName = null;

    // ⚠️ 以下整段从 mindserver.js 的 `io.on('connection')` 内**原样搬来**（连缩进都没动）。
    //    外层这个裸块就是为了保住原缩进 ⇒ 与拆分前逐字节可比。
    {
        /**
         * ★★★ R4 S2#9：把某个 agent 的通道绑到这条连接上 —— **要求 agent 身份 + 唯一占用**。
         *
         * 缺陷原貌：这两个事件都没有身份校验，任何持 token 的面板连接都能把自己绑成 agent 通道
         * （`chat-message` 转发给"最后绑上来的那个 socket"），而且两个同名 agent 会互相踢，
         * 玩家消息一半丢、`in_game` 一跳一跳。现在统一走 claimAgentChannel 的裁决，
         * 并且把"被接管"明说给旧连接（不静默换主人）。
         *
         * @returns {boolean} 是否绑定成功
         */
        function bindAgentChannel(agentName, why) {
            const conn = agent_connections[agentName];
            if (!conn) {
                console.warn(`[mindserver] ${why}: 未注册的 agent ${JSON.stringify(agentName)}（可能已删除）`);
                return false;
            }
            const claim = claimAgentChannel(conn, socket, {
                agentIdentity: isAgentIdentity(socket),
                credentialAgentName: credentialAgent(tokenFromSocket(socket)),
                requestedName: agentName,
            });
            if (!claim.ok) {
                console.warn(`[mindserver] ${why} 拒绝绑定 ${agentName}（${claim.reason}）：` +
                    `来源 socket=${socket.id ?? '?'}，当前持有者 socket=${claim.previous?.id ?? '-'}` +
                    (claim.reason === 'identity-required' ? '（只有 agent 进程自己可以占用 agent 通道）'
                        : claim.reason === 'identity-mismatch' ? '（这份凭据不属于这个名字：每只 bot 的凭据只能占用自己的名字）'
                        : ''));
                try { socket.emit('agent-channel-rejected', { agent: agentName, reason: claim.reason }); } catch { /* 断开中 */ }
                return false;
            }
            if (claim.takeover && claim.previous) {
                console.warn(`[mindserver] agent 通道接管：${agentName} 旧连接 socket=${claim.previous.id ?? '?'} → ` +
                    `新连接 socket=${socket.id ?? '?'}（${claim.reason}）—— 旧连接已摘除`);
                // 明确告诉被顶掉的那条连接（原来是"静默换主人"，面板/旧进程都不知道自己已经不在通道上了）
                try { claim.previous.emit('agent-channel-taken-over', { agent: agentName }); } catch { /* 断开中 */ }
                try { claim.previous.disconnect?.(true); } catch { /* 已经断了 */ }
            }
            conn.socket = socket;
            // ★ R6 #2：把「这条连接是哪个 agent」写成**服务端判定**的戳。
            //   任务板（board_server.js）需要知道"你是谁"才能拒绝冒充：原来它只能取
            //   `payload.bot`（客户端自述 ⇒ 任何连接都能声称自己是任意 bot）。
            //   这里的值来自 agent 自己声明的名字 **+ 服务端唯一占用裁决**（claimAgentChannel），
            //   下游（board:hello 等）据此比对，就不再是"自报"了。
            //   诚实边界：仍是"持有 agent 凭据的进程"粒度，不是每 agent 一份凭据（见 control.md 残留）。
            try {
                if (!socket.data) socket.data = {};
                socket.data.agentName = agentName;
            } catch { /* 桩 socket 不可写：下游按"无绑定"处理 */ }
            return true;
        }

        socket.on('connect-agent-process', (agentName) => {
            if (bindAgentChannel(agentName, 'connect-agent-process')) agentsStatusUpdate();
        });

        socket.on('login-agent', (agentName) => {
            if (!bindAgentChannel(agentName, 'login-agent')) return;
            agent_connections[agentName].in_game = true;
            curAgentName = agentName;
            agentsStatusUpdate();
        });

        socket.on('disconnect', () => {
            // ★ R4 S2#9：只有**当前持有者**断开才清空 —— 否则被接管的旧连接迟到的 disconnect
            //   会把新主人的绑定抹掉（表现为"刚起来就 in_game=false、收不到玩家消息"）。
            if (curAgentName && agent_connections[curAgentName]?.socket === socket) {
                console.log(`Agent ${curAgentName} disconnected`);
                agent_connections[curAgentName].in_game = false;
                agent_connections[curAgentName].socket = null;
                agentsStatusUpdate();
            }
            if (agent_listeners.includes(socket)) {
                removeListener(socket);
            }
            // ★ 第四轮审计 ①：面板会话断开 ⇒ 它签发的**未核销**绑定码作废
            //   （"绑定当前面板会话"的另一半；已绑定成功的条目不受影响）。
            try {
                const sid = socket.id;
                if (sid) {
                    for (const name of Object.keys(agent_connections)) {
                        const file = codesFileOf(name);
                        // ★ R6 #21：写前 CAS + "没有我的码就什么都不写"（幂等）。
                        //   原来这里是裸的"读 → 判 → 写"，与游戏内核销并发时能把**已核销**的码
                        //   写回去（复活一次性码）。
                        const out = mutateStoreFile(file, (store) => {
                            if (!store.codes.some((c) => c.sessionId === sid)) return null;
                            const r = revokeSessionCodes(store, sid);
                            return r.removed > 0 ? { store: r.store, result: r.removed } : null;
                        }, {
                            what: `${name} 的绑定码表`,
                            verify: (store) => !store.codes.some((c) => c.sessionId === sid),
                        });
                        if (out.ok && out.result > 0) {
                            console.log(`[mindserver] 面板会话 ${sid} 断开：作废 ${out.result} 个未核销绑定码（${name}）`);
                        }
                    }
                }
            } catch (e) {
                console.warn(`[mindserver] 作废面板绑定码失败（不影响其他功能）：${e?.message ?? e}`);
            }
        });

        /**
         * ★ R6 #26：chat-message 补身份校验 —— 只有 agent 身份能发（面板走 send-message）；
         * 目标过 knownAgent；载荷要形状（message 非空、≤2000）；限流 30/10s。
         * 原来任何持 token 连接都能向任意 bot 注入"聊天消息"（进 LLM 上下文 = 提示注入）。
         */
        socket.on('chat-message', (agentName, json) => {
            if (!isAgentIdentity(socket)) {
                console.warn(`[mindserver] 丢弃伪造的 chat-message：连接不是 agent 身份，声称目标=${JSON.stringify(agentName)}`
                    + '（面板发玩家消息请用 send-message）');
                return;
            }
            if (!takeToken(socket, 'chat-message', 30, 10000)) return;
            const targetName = knownAgent(agentName);
            if (!targetName) {
                console.warn(`[mindserver] 丢弃 chat-message：未知目标 ${JSON.stringify(agentName)}`);
                return;
            }
            const target = agent_connections[targetName];
            // 停掉的 agent socket 为 null，原来直接 .socket.emit 会让 mindserver 崩（同 D25）
            if (!target?.socket) {
                console.warn(`Agent ${targetName} tried to send a message but is not logged in`);
                return;
            }
            const message = json?.message;
            if (typeof message !== 'string' || !message || message.length > 2000) {
                console.warn(`[mindserver] 丢弃 chat-message：message 形状非法（${typeof message}`
                    + `${typeof message === 'string' ? `，长度 ${message.length}` : ''}）`);
                return;
            }
            // ★ R11 SEC-06：**白名单拷贝**，不再把整份 payload 原样转给目标 bot 的会话队列。
            //
            // 缺陷原貌：原来 `target.socket.emit('chat-message', curAgentName, json)` —— json 是
            // 发送方 agent 进程构造的**任意对象**，整份进了目标 bot 的会话队列（`convo.queue(received)`）。
            // 这与 `send-message` 那条路径的白名单口径**不一致**（那边明确只拷字段）：
            // 一个被投毒的 agent（或它的模型输出）可以在 payload 里塞任意键，
            // 下游任何"顺手读一下 received.xxx"的代码就会读到发送方控制的内容。
            //
            // 白名单 = 发送方 `sendToBot()` 实际会构造的三个键（`conversation.js:233-237`）：
            //   message / start / end。**未知键显式忽略并告警**（不静默）。
            // 因为这里已经把未知键挡在外面，`conversation.receiveFromBot` 不需要再改
            // （它归 core-agent；本单**没有**动 `conversation.js` 一行 —— 边界见台账）。
            const { payload: clean, dropped } = sanitizeChatRelayPayload(json);
            if (dropped.length) {
                console.warn(`[mindserver] chat-message 丢弃未知字段（${curAgentName} → ${targetName}）: ${dropped.slice(0, 8).join(', ')}`);
            }
            console.log(`${curAgentName} sending message to ${targetName}: ${message}`);
            target.socket.emit('chat-message', curAgentName, clean);
        });
    }
}

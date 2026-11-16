/**
 * server 域的 **controller**（协议适配层）。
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
 * 负责的事件：`server-status`、`server-start`、`server-stop`、`server-log`、`shutdown`
 */

export function registerServerController(socket, deps) {
    const {
        ROLE_AGENT, agentNameOfSocket, agent_connections, isPanelConnection, procCtrl, requirePanel,
        rootSettings, shutdownOnce, socketRole, takeToken, taskIdOf,
    } = deps;

    let taskModeShutdownFired = false;

    // ⚠️ 以下整段从 mindserver.js 的 `io.on('connection')` 内**原样搬来**（连缩进都没动）。
    //    外层这个裸块就是为了保住原缩进 ⇒ 与拆分前逐字节可比。
    {
        // ---- 配置向导：paper 服务进程管理 ----
        // ★ R6 #2：这四条是**管理面**（起/停 Minecraft 服务、读服务端日志）。
        //   agent 子进程不需要它们；原来它们在握手门后对谁都开放 ——
        //   一个被提示注入的 bot 可以 `server-stop` 把整个服关掉。现在只给面板。
        socket.on('server-status', async (callback) => {
            const cb = typeof callback === 'function' ? callback : () => { };
            if (!takeToken(socket, 'server-status', 60, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
            if (!requirePanel('server-status', cb)) return;
            try { cb(await procCtrl.getStatus()); }
            catch (e) { cb({ ok: false, reason: String(e && e.message || e) }); }
        });

        socket.on('server-start', async (callback) => {
            const cb = typeof callback === 'function' ? callback : () => { };
            if (!takeToken(socket, 'server-start', 6, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
            if (!requirePanel('server-start', cb)) return;
            try { cb(await procCtrl.startServer()); }
            catch (e) { cb({ ok: false, reason: String(e && e.message || e) }); }
        });

        socket.on('server-stop', async (callback) => {
            const cb = typeof callback === 'function' ? callback : () => { };
            if (!takeToken(socket, 'server-stop', 6, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
            if (!requirePanel('server-stop', cb)) return;
            try { cb(await procCtrl.stopServer()); }
            catch (e) { cb({ ok: false, reason: String(e && e.message || e) }); }
        });

        socket.on('server-log', (n, callback) => {
            if (typeof n === 'function') { callback = n; n = 80; }
            const cb = typeof callback === 'function' ? callback : () => { };
            if (!takeToken(socket, 'server-log', 30, 60000)) { cb({ ok: false, reason: 'rate_limited' }); return; }
            if (!requirePanel('server-log', cb)) return;
            try { cb({ ok: true, lines: procCtrl.tailLog(n) }); }
            catch (e) { cb({ ok: false, reason: String(e && e.message || e) }); }
        });
        /**
         * ★★★ R6 #2：`shutdown` —— 关掉**整套**控制面（含任务板、所有 bot）。
         *
         * 缺陷原貌：任何持 token 的连接发一条 `shutdown` 就够了（`shutdownOnce('socket')` →
         * `process.exit(0)`），而 panel / agent 从来没有被区分过。
         *
         * 现在的口径（**判据全在服务端，agent 发来的东西只算"请求"，不算"授权依据"**）：
         *   ① 面板连接 ⇒ 直接允许（面板该能关服）。
         *   ② agent 连接 ⇒ 只有一种情形允许：**服务端启动时自己被配置成任务模式**
         *      （`settings.task` 有 task_id），且这条连接登记的 agent 的配置里就是**那一个** task。
         *      这是既有正常路径：「跑完任务 → 整套退出」（`agent.js` 的 `checkTaskDone → killAll`）。
         *      判据取自 `rootSettings.task` 与 `agent_connections[name].settings.task`（服务端状态），
         *      不取 agent 自述；agent 若额外带了 `task_id`，必须与启动配置**相等**，否则拒绝。
         *   ③ 同一个 task 只允许触发一次（幂等）：第二次回 `already-finished`，不再重复收尾。
         *   ④ 其它一切（agent 在面板模式、未知角色）⇒ 拒绝 + `control-denied`。
         */
        socket.on('shutdown', (payload) => {
            const ack = typeof payload === 'function' ? payload : null;
            const claim = (payload && typeof payload === 'object' && !ack) ? payload : {};

            if (isPanelConnection()) {
                // F-EXEC-102（2026-11-06）：不再"发信号 + 2 秒后硬退"，走 shutdownAndWait。
                shutdownOnce('socket');
                if (ack) { try { ack({ ok: true, accepted: true, by: 'panel' }); } catch { /* 断开中 */ } }
                return;
            }

            const deny = (reason) => {
                console.warn(`[mindserver] 拒绝 shutdown（${reason}）：当前角色=${socketRole(socket) ?? 'unknown'}` +
                    '。关服是管理面能力，只给面板；agent 只有在任务模式下、且完成的是启动时配置的那个 task 才允许收尾。');
                try { socket.emit('control-denied', { event: 'shutdown', reason, role: socketRole(socket) ?? null }); } catch { /* 断开中 */ }
                if (ack) { try { ack({ ok: false, reason, accepted: false }); } catch { /* 断开中 */ } }
            };

            if (socketRole(socket) !== ROLE_AGENT) { deny('panel_only'); return; }

            const bootTaskId = taskIdOf(rootSettings?.task);
            if (!bootTaskId) { deny('not-task-mode'); return; }

            const name = agentNameOfSocket(socket);
            if (!name) { deny('agent-not-bound'); return; }

            const agentTaskId = taskIdOf(agent_connections[name]?.settings?.task);
            if (agentTaskId && agentTaskId !== bootTaskId) {
                deny(`task-mismatch（本连接登记的是 ${agentTaskId}，启动配置的是 ${bootTaskId}）`);
                return;
            }
            if (claim && claim.task_id != null && String(claim.task_id) !== bootTaskId) {
                // agent 自述的 task 只能**收窄**许可，不能扩大。
                deny(`claimed-task-mismatch（${String(claim.task_id)} ≠ ${bootTaskId}）`);
                return;
            }
            if (taskModeShutdownFired) {
                console.warn(`[mindserver] 忽略重复的 shutdown（task ${bootTaskId} 已经收尾过）`);
                try { socket.emit('control-denied', { event: 'shutdown', reason: 'already-finished', task_id: bootTaskId }); } catch { /* 断开中 */ }
                if (ack) { try { ack({ ok: false, reason: 'already-finished', accepted: false }); } catch { /* 断开中 */ } }
                return;
            }

            taskModeShutdownFired = true;
            console.log(`[mindserver] 任务模式收尾：agent ${name} 报告 task ${bootTaskId} 结束 ⇒ 由**服务端**收整套` +
                '（这是启动配置决定的行为，不是 agent 的权限）');
            if (ack) { try { ack({ ok: true, accepted: true, by: 'server-task-mode', task_id: bootTaskId }); } catch { /* 断开中 */ } }
            shutdownOnce('agent-task-done');
        });
    }
}

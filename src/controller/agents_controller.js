/**
 * agents 域的 **controller**（协议适配层）。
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
 * 负责的事件：`create-agent`、`get-settings`、`set-agent-settings`、`restart-agent`、`stop-agent`、`start-agent`、`destroy-agent`、`stop-all-agents`、`listen-to-agents`
 */

export function registerAgentsController(socket, deps) {
    const {
        CONTROL_CODE, ROLE_AGENT, ackFn, addListener, agent_connections, agent_listeners, agentsStatusUpdate,
        credentialAgent, forgetAgentConn, idempotentHandler, isStaleAgentConn, knownAgent, mindcraft,
        requirePanel, sanitizeAgentSettings, schemaViolation, settings_spec, socketRole, takeToken,
        tokenFromSocket, validateNameFormat, validateSettingsShape,
    } = deps;

    // ⚠️ 以下整段从 mindserver.js 的 `io.on('connection')` 内**原样搬来**（连缩进都没动）。
    //    外层这个裸块就是为了保住原缩进 ⇒ 与拆分前逐字节可比。
    {
        socket.on('create-agent', async (settings, callback) => {            console.log('API create agent...');
            // 客户端可能只带一个 ack 函数（畸形事件也要能安全应答）
            if (typeof settings === 'function' && callback === undefined) { callback = settings; settings = undefined; }
            // ★ R4 S1#5：**ack 必须永远安全**。原来是裸 `callback(...)`：客户端 emit 时
            //   不带 ack ⇒ TypeError: callback is not a function ⇒ async 处理器抛 ⇒
            //   （Node 22）未处理的 Promise 拒绝 ⇒ 整个控制面退出。现在统一走 ack()。
            const ack = (payload) => {
                if (typeof callback !== 'function') return;
                try { callback(payload); } catch (e) {
                    console.warn(`[mindserver] create-agent 回执失败（客户端可能已断开）：${e?.message ?? e}`);
                }
            };
            // ★ F-WEB-203：`create-agent` 会 **spawn 一个新 bot 进程**（连 MC 服务器、吃内存与 LLM 配额），
            // 原来完全无限流 ⇒ 单连接可无限拉起 agent。按来源限 5 次/60 秒。
            if (!takeToken(socket, 'create-agent', 5, 60000)) {
                ack({ success: false, error: '太频繁：create-agent 限 5 次/分钟' });
                return;
            }
            // ★ R6 #2：spawn 新进程 = 管理面动作，只给面板。
            if (!requirePanel('create-agent', () => ack({ success: false, error: 'panel_only' }))) return;
            // ★ S-1：`confirm` 是协议层确认标记，不是配置项 —— 先摘出来，免得混进 settings_spec 校验。
            const confirm = settings?.confirm === true;
            if (settings && typeof settings === 'object') delete settings.confirm;
            // ★★★ R4 S1#5：**先校验形状**（null / 字符串 / 数组 / profile 不是对象 ⇒ 当场拒绝）。
            //   不做这一步的话，下面 `key in settings` 会抛 TypeError ⇒ 打挂整个控制面。
            {
                const shapeErr = validateSettingsShape(settings);
                if (shapeErr) {
                    console.warn(`[mindserver] create-agent 拒绝非法 settings：${shapeErr}`);
                    ack({ success: false, error: shapeErr });
                    return;
                }
            }
            // ★ S-1：`allow_insecure_coding` = 让模型在本机写并执行代码（本机 root）。
            //   开它必须带 confirm:true（同 PUT /api/config 的门），否则不 spawn、不写盘。
            if (settings.allow_insecure_coding === true && !confirm) {
                console.warn('[mindserver] 拒绝 create-agent：allow_insecure_coding 需要 confirm:true');
                ack({ success: false, error: 'CONFIG_CONFIRM_REQUIRED' });
                return;
            }
            for (let key in settings_spec) {
                if (!(key in settings)) {
                    if (settings_spec[key].required) {
                        ack({ success: false, error: `Setting ${key} is required` });
                        return;
                    }
                    else {
                        settings[key] = settings_spec[key].default;
                    }
                }
            }
            for (let key in settings) {
                if (!(key in settings_spec)) {
                    delete settings[key];
                }
            }
            // ★ F-EXEC-112（2026-11-06）：**按 spec 校验 type / options**。
            //
            // 原来这段只读 `required` 与 `default`，`type` 与 `options` **全仓零读取**
            // ⇒ 前端传什么类型都收（`port: "abc"`、`auth: "whatever"`、`load_memory: "false"` 都会进到 agent），
            // 到了 agent 侧才以各种莫名错误炸开，排查时完全指不到"是面板传错了"。
            // 现在在**入口**就拒，并且给出**可读原因**（不是静默丢弃、也不是静默接受）。
            //
            // 两条宽容规则（都有日志，不算静默）：
            //   · `number` 接受"能表示成有限数字的字符串"（面板输入框天然产出字符串），**转成数字并 warn**；
            //   · `boolean` 只接受真布尔（`"false"` 字符串**不接受** —— 它 truthy，静默转 true 会埋雷）。
            {
                const bad = schemaViolation(settings, settings_spec);
                if (bad) {
                    console.warn(`[mindserver] create-agent 拒绝非法 settings：${bad}`);
                    ack({ success: false, error: bad });
                    return;
                }
            }
            if (settings.profile?.name) {
                // 第2条：名字**先用同一份规则校验**，再往下走。
                // 原来这里只查重不查格式，名字一路拼到 prompter.js 的 `./bots/<name>` 上，
                // 而 agent 侧的 validateNameFormat 要晚 58 行才跑 —— 文件早写出去了。
                // 复用 agent 侧那一份（connection_handler.js:87），规则只能有一个真相。
                const nameCheck = validateNameFormat(settings.profile.name);
                if (!nameCheck.success) {
                    console.warn(`[mindserver] create-agent 拒绝非法 profile.name: ${JSON.stringify(settings.profile.name)}`);
                    ack({ success: false, error: nameCheck.msg });
                    return;
                }
                if (settings.profile.name in agent_connections) {
                    // ★ R6 #72：**残留条目**（进程已自己退出、通道也断了）不该挡住重建。
                    //   原来只在 destroy-agent 成功时删表，而子进程自杀走的是 unregister → destroyAgent
                    //   （mindcraft 只管 agent_processes）⇒ agent_connections 里留下**永久**条目：
                    //   面板显示"还在"、同名 create-agent 被永久拒（Agent already exists）。
                    if (isStaleAgentConn(settings.profile.name, mindcraft)) {
                        console.warn(`[mindserver] create-agent：${settings.profile.name} 的注册项是残留`
                            + '（无进程、无通道），先摘掉再重建');
                        forgetAgentConn(settings.profile.name);
                    } else {
                        ack({ success: false, error: 'Agent already exists' });
                        return;
                    }
                }
                let returned;
                try {
                    returned = await mindcraft.createAgent(settings);
                } catch (e) {
                    console.error('[mindserver] create-agent 失败：', e);
                    ack({ success: false, error: String(e?.message ?? e) });
                    return;
                }
                ack({ success: returned.success, error: returned.error });
                let name = settings.profile.name;
                if (!returned.success && agent_connections[name]) {
                    // ★ R4 S1#4：确认退出之后才摘掉注册项（destroyAgent 自己会等；这里 await 是因为
                    //   它现在返回 Promise —— 不 await 就会在子进程还活着时先删 conn，留下孤儿）
                    await mindcraft.destroyAgent(name);
                    forgetAgentConn(name);
                }
                agentsStatusUpdate();
            }
            else {
                console.error('Agent name is required in profile');
                ack({ success: false, error: 'Agent name is required in profile' });
            }
        });

        /**
         * ★ R6 #27 + #25：读设置收口 —— 限流 20/min；agent 连接只能读自己那一条
         * （身份取服务端判定，未绑定时退回凭据归属）；名字过 knownAgent（原型链键不再是 agent 名）；
         * ack 永远安全。面板仍可读任意已注册项（设置页的正常路径）。
         */
        socket.on('get-settings', (agentName, callback) => {
            const cb = typeof callback === 'function' ? callback : () => { };
            if (!takeToken(socket, 'get-settings', 20, 60000)) { cb({ error: 'rate_limited' }); return; }
            const wanted = knownAgent(agentName);
            if (!wanted) { cb({ error: `Agent '${agentName}' not found.` }); return; }
            if (socketRole(socket) === ROLE_AGENT) {
                const owner = socket?.data?.agentName ?? credentialAgent(tokenFromSocket(socket));
                // ★ T7-1：owner 取不到时要 fail-closed，不能短路成"放行读任意 agent"。
                if (!owner) {
                    console.warn('[mindserver] 拒绝 get-settings：agent 连接没有可归属的身份（未绑定也未映射凭据）');
                    cb({ error: 'identity-unbound' });
                    return;
                }
                if (owner !== wanted) {
                    console.warn(`[mindserver] 拒绝 get-settings(${wanted})：agent 连接只能读自己的设置（本连接 = ${owner}）`);
                    cb({ error: 'identity-only' });
                    return;
                }
            }
            cb({ settings: agent_connections[wanted].settings });
        });
        // 第1条 ②：运行期设置只走白名单。allow_insecure_coding（= 远程开代码执行 = 本机 root）、
        // blocked_actions（清空即可放出 !newAction 等被封命令）、profile（里面是 owner 名单）
        // 一律丢弃并告警，不再「照存 + 重启生效」。
        socket.on('set-agent-settings', (agentName, settings) => {
            // ★ R6 #2：运行期改别人的设置 = 管理面动作（面板「设置」页用）。
            //   agent 子进程不需要它（它自己的配置走 get-settings 读回），所以只给面板 + 限流。
            if (!takeToken(socket, 'set-agent-settings', 30, 60000)) return;
            if (!requirePanel('set-agent-settings')) return;
            // ★ R6 #25：原来是 `agent_connections[agentName]` —— `'constructor'` 拿到 `Object`
            //   构造函数（真值）⇒ `agent.setSettings` 不是函数 ⇒ 抛进 socket.io 派发。一律过 knownAgent()。
            const wanted = knownAgent(agentName);
            if (!wanted) {
                console.warn(`[mindserver] 忽略 set-agent-settings：未知 agent ${JSON.stringify(agentName)}`);
                return;
            }
            const agent = agent_connections[wanted];
            if (!agent) return;
            const { settings: safe, dropped } = sanitizeAgentSettings(settings);
            if (dropped.length) {
                // SEC-08：`minecraft_version` 的值非法时也走这条 dropped（与白名单外的键同一路径），
                // 所以文案要同时覆盖"键不在白名单"和"值格式不合法"两种情形。
                console.warn(`[mindserver] set-agent-settings 丢弃字段（${agentName}，非白名单或值不合法）: ${dropped.join(', ')}`);
            }
            if (Object.keys(safe).length === 0) return;
            // 保留已有字段，只覆盖白名单里给到的键（原来整份替换会把没发的字段抹成 undefined）
            agent.setSettings({ ...agent.settings, ...safe });
            // 停着的 agent 没有 socket：设置照存，下次启动生效（同 D25）
            agent.socket?.emit('restart-agent');
        });

        // ★ R11 SEC-07：破坏性控制事件接幂等（requestId 见 parseControlArgs / registerIdempotentControl）
        socket.on('restart-agent', idempotentHandler(socket, 'restart-agent', (agentName, callback) => {
            const ack = ackFn(callback);
            console.log(`Restarting agent: ${agentName}`);
            // ★ F-WEB-203：`restart-agent` 循环比"刷消息"更伤可用性 —— 每点一次就杀一个 bot 进程
            // 再拉起，反复点能把机器拖垮。按来源限 3 次/60 秒（正常使用远低于此）。
            if (!takeToken(socket, 'restart-agent', 3, 60000)) {
                ack({ ok: false, code: CONTROL_CODE.RATE_LIMITED, message: '太频繁：restart-agent 限 3 次/60 秒' });
                return;
            }
            // ★ R6 #2：重启 agent = 管理面动作，只给面板（agent 不能重启别人/自己）。
            if (!requirePanel('restart-agent', () => ack({ ok: false, code: CONTROL_CODE.PANEL_ONLY, message: '只有面板能操作' }))) return;
            // D25：停掉的 agent socket 为 null（面板上重启按钮仍可点），原来这里直接崩掉整个 mindserver
            // ★ R6 #25：名字一律过 knownAgent（原型链键不再是"任意字符串 = agent 名"）。
            const restartName = knownAgent(agentName);
            if (!restartName) {
                console.warn(`[mindserver] 忽略 restart-agent：未知 agent ${JSON.stringify(agentName)}`);
                ack({ ok: false, code: CONTROL_CODE.UNKNOWN_AGENT, message: `未知 agent：${String(agentName)}` });
                return;
            }
            const conn = agent_connections[restartName];
            if (!conn?.socket) {
                console.warn(`Agent ${agentName} is not running, cannot restart`);
                ack({ ok: false, code: CONTROL_CODE.NOT_RUNNING, message: '这只 bot 没有在运行' });
                return;
            }
            conn.socket.emit('restart-agent');
            ack({ ok: true });
        }));

        socket.on('stop-agent', idempotentHandler(socket, 'stop-agent', (agentName, callback) => {
            const ack = ackFn(callback);
            // ★ R6 #2：停一只是管理面动作（原来完全无限流、也不区分主体）。
            if (!takeToken(socket, 'stop-agent', 10, 60000)) {
                ack({ ok: false, code: CONTROL_CODE.RATE_LIMITED, message: '太频繁：stop-agent 限 10 次/60 秒' });
                return;
            }
            if (!requirePanel('stop-agent', () => ack({ ok: false, code: CONTROL_CODE.PANEL_ONLY, message: '只有面板能操作' }))) return;
            // ★ R6 #25：stopAgent('constructor') 原来会直接打到进程表上（原型链键）。
            const stopName = knownAgent(agentName);
            if (!stopName) {
                console.warn(`[mindserver] 忽略 stop-agent：未知 agent ${JSON.stringify(agentName)}`);
                ack({ ok: false, code: CONTROL_CODE.UNKNOWN_AGENT, message: `未知 agent：${String(agentName)}` });
                return;
            }
            mindcraft.stopAgent(stopName);
            agentsStatusUpdate();
            ack({ ok: true });
        }));

        socket.on('start-agent', idempotentHandler(socket, 'start-agent', async (agentName, callback) => {
            const ack = ackFn(callback);
            // ★★ R4 S1#3：`start-agent` 原来**完全无限流**，而它会走 forceRestart（= spawn 进程）。
            //   按来源限 6 次/60 秒（正常使用远低于此：点一次启动/重启算一次）。
            //   注意限流只是外层；真正的双开闸在 AgentProcess.start()（running 时拒绝）与
            //   forceRestart()（并发保护 + 等旧进程退出），两层都在。
            if (!takeToken(socket, 'start-agent', 6, 60000)) {
                console.warn(`[mindserver] 拒绝 start-agent：触发限流（6 次/60s）`);
                ack({ ok: false, code: CONTROL_CODE.RATE_LIMITED, message: '太频繁：start-agent 限 6 次/60 秒' });
                return;
            }
            // ★ R6 #2：起进程 = 管理面动作，只给面板。
            if (!requirePanel('start-agent', () => ack({ ok: false, code: CONTROL_CODE.PANEL_ONLY, message: '只有面板能操作' }))) return;
            const r = await mindcraft.startAgent(agentName);
            if (r && r.started === false) {
                console.warn(`[mindserver] start-agent 未生效（${r.reason}）：${agentName}` +
                    (r.exited === false ? ' —— 旧进程未确认退出，拒绝再起一个（否则就是双开）' : ''));
                try { socket.emit('start-agent-failed', { agent: agentName, reason: r.reason }); } catch { /* 断开中 */ }
                // not-found 是"没有这只 bot"，其余（仍在跑/旧进程未退）都是 ALREADY_RUNNING
                if (r.reason === 'not-found') {
                    ack({ ok: false, code: CONTROL_CODE.UNKNOWN_AGENT, message: `未知 agent：${String(agentName)}` });
                } else {
                    ack({ ok: false, code: CONTROL_CODE.ALREADY_RUNNING, message: `已经在跑了（${r.reason ?? 'started=false'}）` });
                }
                agentsStatusUpdate();
                return;
            }
            agentsStatusUpdate();
            ack({ ok: true, started: true });
        }));

        socket.on('destroy-agent', idempotentHandler(socket, 'destroy-agent', async (agentName, callback) => {
            const ack = ackFn(callback);
            // ★★ R4 S1#4：`destroy-agent` 原来 fire-and-forget：`stop()` 发个 SIGINT 就 `delete` 表项。
            //   忽略 SIGINT 的子进程仍然活着（孤儿）⇒ 继续领单/续租，而控制面**再也管不到它**。
            //   现在：等确认退出（SIGINT → 等 → SIGKILL → 再等）；没确认就**不删**，
            //   并把失败原因回给面板（面板据此提示"还在跑，请查进程表"）。
            if (!takeToken(socket, 'destroy-agent', 3, 60000)) {
                console.warn(`[mindserver] 拒绝 destroy-agent：触发限流（3 次/60s）`);
                ack({ ok: false, code: CONTROL_CODE.RATE_LIMITED, message: '太频繁：destroy-agent 限 3 次/60 秒' });
                return;
            }
            // ★ R6 #2：删 agent（连注册表一起）是管理面动作，只给面板。
            if (!requirePanel('destroy-agent', () => ack({ ok: false, code: CONTROL_CODE.PANEL_ONLY, message: '只有面板能操作' }))) return;
            // ★ R6 #25：`agent_connections['constructor']` 是真值 ⇒ 原来会一路打到 destroyAgent。
            const destroyName = knownAgent(agentName);
            if (!destroyName) {
                console.warn(`[mindserver] 忽略 destroy-agent：未知 agent ${JSON.stringify(agentName)}`);
                ack({ ok: false, code: CONTROL_CODE.UNKNOWN_AGENT, message: `未知 agent：${String(agentName)}` });
                return;
            }
            const r = await mindcraft.destroyAgent(destroyName);
            if (!r?.ok) {
                console.error(`[mindserver] destroy-agent ${agentName} 未确认退出（${r?.reason}）—— **保留注册表**（孤儿仍在领单/续租，需要人工查进程表）`);
                try { socket.emit('destroy-agent-failed', { agent: agentName, reason: r?.reason ?? 'unknown' }); } catch { /* 断开中 */ }
                ack({ ok: false, code: CONTROL_CODE.NOT_RUNNING, message: `没能确认退出（${r?.reason ?? 'unknown'}），注册项已保留` });
                return;
            }
            forgetAgentConn(destroyName);   // 连输出缓冲一起清（同名重建不读上一世的输出）
            console.log(`[mindserver] destroy-agent ${agentName}：已确认退出（${r.reason}${r.escalated ? '，强杀' : ''}），注册项已删除`);
            agentsStatusUpdate();
            ack({ ok: true, destroyed: true });
        }));

        socket.on('stop-all-agents', () => {
            // ★★★ R6 #2：这是「一键杀光全部 bot」—— 原来**既不判角色也不限流**，
            //   于是任何持 token 的连接（含每个 agent 子进程）都能把整套控制面清空。
            //   现在：管理面动作 ⇒ 只给面板 + 按来源限流。
            if (!takeToken(socket, 'stop-all-agents', 3, 60000)) return;
            if (!requirePanel('stop-all-agents')) return;
            console.log('Killing all agents');
            // ★ R6 #25 / #75：`for...in` 会把原型链上的键一起枚举（`constructor`/`toString`…）。
            //   "枚举注册表"这件事必须只走**自有键**。
            for (const name of Object.keys(agent_connections)) {
                mindcraft.stopAgent(name);
            }
        });
        socket.on('listen-to-agents', (callback) => {
            const ack = ackFn(callback);
            // ★★★ R4 S2#10：**幂等**。已经订阅过的连接直接忽略 —— 不消耗限流令牌、不重复注册 relay、
            //   也不会再往 agent_listeners 里塞第二个自己（重复 push 会让同一 socket 收到两份 state-update）。
            if (agent_listeners.includes(socket)) { ack({ ok: true }); return; }
            // ★ R6 #2：订阅状态广播是**面板**的能力（1 Hz 轮询 + relay 注册都会推高服务端负载）。
            //   agent 不订阅这个（它发 bot-output/agent-event，方向相反），所以只给面板。
            if (!requirePanel('listen-to-agents', () => ack({ ok: false, code: CONTROL_CODE.PANEL_ONLY, message: '只有面板能操作' }))) return;
            // ★ F-WEB-203：按来源限 10 次/60 秒（单连接反复订阅可推高服务端负载）。
            if (!takeToken(socket, 'listen-to-agents', 10, 60000)) {
                // takeToken 不回剩余时间：按窗口/容量估一个（10 次/60s ⇒ 每 6 秒回一个令牌）
                ack({ ok: false, code: CONTROL_CODE.RATE_LIMITED, retryAfterMs: 6000 });
                return;
            }
            addListener(socket);
            ack({ ok: true });
        });
    }
}

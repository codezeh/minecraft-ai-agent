# r11 主运行时逻辑审计（mindcraft/src）

- 审计人：core-auditor（团队 global-scan-r11 / 任务 t3）
- 审计时间：2026-11-15
- 审计方式：**只读**。逐文件通读 + 全仓 grep 交叉核对；每条问题的 `file:line` 均已用 `grep -n` / 行号切片复核，行号对应当前 HEAD 工作区。
- 范围：`mindcraft/src/agent/`、`process/`、`models/`、`mindcraft/`、`utils/`、`infra/`、`mindcraft/main.js`、`mindcraft/settings.js`
- 关注面：并发/竞态、错误吞掉、生命周期、边界与类型、与 `web/src/api/types.ts` 的契约一致性
- 不在本文范围：`web/`（前端）、`server/`、任务板 `agent/library/board_*` 的库层语义、安全专项（鉴权/注入）——由其他队员负责；本文仅在必要时引用其结论

> 说明：本仓已有大量前几轮审计留下的注释（`★ R6 #xx` / `BOT-00x` / `T31` 等），本文**不重复**已验证修好的项。**附录 A** 列出"看起来像缺陷但核实为已加固/已对齐"的点，便于队长去重。

---

## 0. 结论摘要

| ID | 严重度 | 位置 | 一句话 |
|---|---|---|---|
| CORE-01 | **高** | `agent/conversation.js:254-259` | `endAllConversations()` 遍历多个会话时对 `null.activeConversation` 取属性 ⇒ `!stfu` 直接抛错，进而打挂进程 |
| CORE-02 | **高** | `agent/agent.js:474`（另 592、1135；`conversation.js:106/124/383`；`mindserver_proxy.js:140`） | `async` 调用被"裸调用"却身在 `try/catch` 内 = 假保护；agent 进程**没有** unhandledRejection 兜底 ⇒ 一次拒绝即进程死亡 |
| CORE-03 | **高** | `mindcraft/mindcraft.js:63-110` | `createAgent` 的"防双开"检查与 spawn 之间跨多个 `await`，无占位锁 ⇒ 并发创建同名 bot 得到**两个进程 + 一个孤儿** |
| CORE-04 | 中 | `mindcraft/main.js:42-75` + `agent/history.js:287-290` + `models/prompter.js:766-767` | 环境变量覆盖**不做类型转换**：`MAX_MESSAGES` 静默失效；`LOG_ALL=false` 反而**开启**全量 prompt 落盘 |
| CORE-05 | 中 | `agent/mindserver_proxy.js:111-117` | 重连后重新注册失败只打一行日志：bot 显示"在线"却收不到任何玩家消息（假在线，永不恢复） |
| CORE-06 | 中 | `mindcraft/mindserver.js:3282-3287` + `agent/mindserver_proxy.js:275-278` | 取状态失败时 `callback(null)` 被上游当成"成功空状态" ⇒ 清掉缓存帧、且面板标注为**新鲜** |
| CORE-07 | 中 | `agent/agent.js:1251-1262` + `agent/tasks/tasks.js:478-489` | 任务收场无幂等闩：成功后每 300ms 重跑 `isDone()`（含 `/clear` 广播、校验器全量扫描）直到进程退出 |
| CORE-08 | 中 | `agent/conversation.js:106/124/383` vs `agent/agent.js:473-474` | `handleMessage` 并发重入无互斥：同一回合可被"聊天"与"催prompt"同时开两次 ⇒ 重复执行命令/双份回复 |
| CORE-09 | 中 | `models/prompter.js:150-155` | `writeFileSync` 第三参写成**回调**（永不执行）⇒ 成功日志永不打印、失败原因此丢失；且 `new Error(msg, err)` 第二参被丢弃 |
| CORE-10 | 中 | `agent/mindserver_proxy.js:354,362` | `get-memory` 硬编码 `./bots/<name>/memory.json`（绕开 `botsRootOf()`）且 `bytes` 用字符数冒充字节数 |
| CORE-11 | 中 | `agent/mindserver_proxy.js:337`；`agent/tasks/tasks.js:408` | 面板"任务指示"恒为 `present:true, name:null`；`this.task_id` 从未赋值 ⇒ `resetHellsKitchenProgress()` 是死代码 |
| CORE-12 | 中 | `mindcraft/mcserver.js:157-158`（另 45） | `version=auto` 且服务器没有数字版本号时 `null.startsWith` 崩；MOTD 为纯字符串/缺失时回调内未捕获异常 |
| CORE-13 | 低 | `agent/conversation.js:103-109` | `wait_time_limit` 无上限翻倍，"对方没回应"的催prompt 会永久失效（30s→60s→…→∞） |
| CORE-14 | 低 | `agent/agent.js:923-926` | 会话分支 `routeResponse(source, res)` 漏传 `{internal}`，与 975 行注释"所有调用点都已显式传"相反 |
| CORE-15 | 低 | `mindcraft/main.js:31-39,48,65,87-91` | 启动期 `JSON.parse` 与逐 profile 创建均无兜底 ⇒ 坏配置/坏环境变量直接抛；多 profile 时留下"起了一半"的进程 |
| CORE-16 | 低 | `mindcraft/mindserver.js:3270-3277` | 每秒一次的 `Promise.race` 兜底定时器**从不 clear**，常态下每秒泄漏一个 6s 定时器 |
| CORE-17 | 低 | `agent/agent.js:548-570` | `_handleDeath` 直接 `this.bot.entity.position` 无守卫；`death_pos` 与当前位置可能是同一引用 ⇒ 距离/建议不可靠 |

统计：高 3 / 中 9 / 低 5，共 17 条。

---

## 1. CORE-01（高）`endAllConversations()` 会对 `null.activeConversation` 取属性

**位置**：`mindcraft/src/agent/conversation.js:254-259`（判据行 257），调用方 `conversation.js:273-276`

**证据摘录**

```js
254:    endConversation(sender) {
255:        if (this.convos[sender]) {
256:            this.convos[sender].end();
257:            if (this.activeConversation.name === sender) {   // ← activeConversation 可能已是 null
258:                this._stopMonitor();
259:                this.activeConversation = null;
```

```js
273:    endAllConversations() {
274:        for (const sender in this.convos) {
275:            this.endConversation(sender);
276:        }
```

**触发场景**
1. bot 曾与 bot A 进行过会话（`convos.A` 建立且 `active`），此前也与 bot B 聊过（`convos.B` 仍留在表里，`active=false`）；
2. 玩家说 `!stfu` → `agent.shutUp()`（`agent.js:658-668`）→ `convoManager.endAllConversations()`；
3. `for...in` 按插入序先处理 A：`convos.A.end()` 后 `activeConversation = null`；
4. 继续处理 B：`endConversation('B')` → 判据行读 `null.name` ⇒ `TypeError: Cannot read properties of null (reading 'name')`。

**后果**（这条之所以定"高"，是因为它有确定的杀伤链）
`endConversation` 抛 → `endAllConversations` 抛 → `shutUp()` 抛 → `!stfu` 的 `perform` 抛 → `commands/index.js:534-539` 的 `try { await command.perform(...) } finally {...}` **只有 finally 没有 catch** → 继续抛 → `handleMessage` reject → `agent.js:474` 是裸调用 ⇒ **unhandled rejection**，而 agent 子进程**未安装** `process.on('unhandledRejection')`（全仓只有 `mindcraft.js` 控制面装了，见 `mindserver.js:562/568`）⇒ Node 默认终止进程。玩家体验：一句 `!stfu` 让 bot 直接掉线重连。

**修复建议**
- `conversation.js:257` 改为 `if (this.activeConversation && this.activeConversation.name === sender)`；
- `endAllConversations()` 每个会话独立 `try/catch`（一个会话收尾失败不许中断整轮，也不许外溢到命令层）；
- 顺带把 `commands/index.js:534` 的 `try/finally` 补成 `try/catch/finally`，把命令实现抛错转成一行可读结果返回给模型（"命令内部错误"），避免任何单条命令实现都能打挂进程。

**验证方式**
- 离线用例（`tools/core01_endconv_unit.mjs`）：构造 `convoManager.convos = { A: active, B: inactive }`，调 `endAllConversations()`，断言不抛且 `activeConversation === null`；连调两次（幂等）；
- 回归：真机两只 bot 互聊两条后，玩家发 `!stfu`，观察进程 pid 不变、日志无 `unhandledRejection`。

---

## 2. CORE-02（高）`async` 裸调用伪装成 `try/catch` 保护 ⇒ 一次拒绝即进程死亡

**位置**（同类 6 处，全部已核对）
| # | 位置 | 代码 |
|---|---|---|
| ① | `agent/agent.js:473-475` | `let translation = await handleEnglishTranslation(message); this.handleMessage(username, translation);`（在 458 行起的 `respondFunc` 的 `try` 内） |
| ② | `agent/agent.js:592` | `_handleDeath()` 内 `this.handleMessage('system', ...)`，无 catch |
| ③ | `agent/agent.js:1133-1136` | idle 回调里 `this.actions.resumeAction();` 无 `.catch` |
| ④ | `agent/conversation.js:106` | `setInterval` 回调里 `agent.handleMessage('system', ...)` |
| ⑤ | `agent/conversation.js:124` | `setTimeout` 回调里 `agent.handleMessage('system', ...)` |
| ⑥ | `agent/conversation.js:383` | `_handleFullInMessage()` 内 `agent.handleMessage(sender, ...)` |
| ⑦ | `agent/mindserver_proxy.js:138-144` | `try { this.agent.respondFunc(...) } catch {...}` —— `respondFunc` 是 `async`，拒绝**不会**进这个 catch |

**证据摘录**（①，最典型）

```js
462:            try {
...
473:                    let translation = await handleEnglishTranslation(message);
474:                    this.handleMessage(username, translation);   // 返回 Promise，未 await / 未 catch
475:                }
476:            } catch (error) {
477:                console.error('Error handling message:', error);
478:            }
```

**触发场景**
`handleMessage` 内部任何一处 reject 即可：`executeCommand` 抛（见 CORE-01）、`history.add/save` 抛（`capSize` 遇到异常字段）、板 RPC 抛、`promptConvoResult` 抛（`prompter.js:344` 的 `sendRequest` 若非适配器契约实现）。玩家聊天（①）、别的 bot 消息（⑦）、死亡提示（②）、会话超时催prompt（④⑤）四条路径都能触发。

**后果**
- 进程被 Node 默认策略带走 ⇒ 父进程按"起不足 10s"退避重启（`agent_process.js:79`），玩家看到 bot 反复上下线；
- 日志里只有一行 `UnhandledPromiseRejection` + 一行 `Error handling message:`（①的 catch 从不生效，因为抛出发生在微任务里）——**排障时最容易被误判成"网络问题"**。

**修复建议**
1. 逐点补 `.catch`（本仓已有正确范式：`agent.js:1216-1224` 的 `saveMemoryQuietly()`、`conversation.js:265-267` 的 `_resumeSelfPrompter().catch(...)`）：
   - ① `void this.handleMessage(...).catch(e => console.error('[chat] 回合失败（已兜住）:', e))`
   - ②③⑥⑦ 同形；
2. 在 `process/init_agent.js` 安装 **process 级** `unhandledRejection` / `uncaughtException` 兜底（与 `mindserver.js:558-590` 的 `installCrashGuards` 同构，默认"记栈不退出"，可用环境变量切严格模式）——
   **但这只是网，不是修复**：①~⑦ 仍必须逐点接住，否则症状从"进程死"退化成"静默丢消息"；
3. 增加 CI 断言：`grep -n "handleMessage(\|respondFunc(" src/ | grep -v "await\|\.catch\|function "` 必须为空。

**验证方式**
- 静态：上述 grep 断言归零；
- 离线：把 `history.add` 打成 `throw`，触发一次 `respondFunc`，用 `process.once('unhandledRejection', ...)` 计数断言为 0；
- 真机：`!stfu`（CORE-01 场景）后进程 pid 不变。

---

## 3. CORE-03（高）`createAgent` 缺"占位锁" ⇒ 并发创建同名 bot 双开

**位置**：`mindcraft/src/mindcraft/mindcraft.js:63-69`（检查）、`74`（`registerAgent`，同步）、`80`（第一个 `await`）、`99-110`（spawn 与写表）

**证据摘录**

```js
63:    if (agent_processes[settings.profile.name]?.running && agent_processes[settings.profile.name]?.process) {
64:        console.error(`[create] ${settings.profile.name} 的进程仍在运行，拒绝重复创建（会双开）`);
...
72:    const agentIndex = agent_count++;
73:    const viewer_port = 3000 + agentIndex;
74:    registerAgent(settings, viewer_port);
...
80:            const server = await getServer(settings.host, settings.port, settings.minecraft_version);  // ← 第一个 await
...
99:        const agentProcess = new AgentProcess(agent_name, mindserver_port, { agentToken });
...
109:        agentProcess.start(load_memory, init_message, agentIndex);
110:        agent_processes[settings.profile.name] = agentProcess;   // ← 只有到这里才"占坑"
```

**触发场景**
面板/脚本在同一个事件循环窗口内连发两条 `create-agent`（同名）：
- `mindserver.js:2434` 的处理器是 `async`，两条会在 `await mindcraft.createAgent(settings)`（`mindserver.js:2535`）处并发；
- 两条都在 `mindserver.js` 的 `settings.profile.name in agent_connections` 检查**之后**才进入 `createAgent`；
- 进入后第 63 行的进程表检查对**两条都**为假（第一条还没走到 110）；随后都 `await getServer(...)`（可长达 1s+，`mcserver.js:144`），窗口足够；
- 结果：`start()` 被调用两次，**两个子进程**，`agent_processes[name]` 被第二条覆盖。

`AgentProcess.start()` 自身的"拒绝重复启动"闸（`agent_process.js:132-135`）在这里**无效**：那是**同一个** `AgentProcess` 实例上的闸，而这里创建了两个不同实例。

**后果**
- 同名两个 node 进程同时登录：mindserver 的 `claimAgentChannel` 互踢 ⇒ `in_game` 跳变、玩家消息一半丢（该文件 480 行注释描述的正是这个症状）；
- `agent_processes` 只留第二个句柄 ⇒ 第一个是**不可管理孤儿**：继续持 board 连接、领单、续租，面板看不到、`!stop` 到不了、`destroy-agent` 也管不到；
- 顺带：`agent_count++`（72 行）在失败路径不回滚，反复失败的创建会让 `viewer_port` 一路漂移。

**修复建议**
"先占坑再 await"——在函数**进入同步段**就占位（与 `agent_process.js:322-325` 的 `_restarting` 闸同构）：

```js
if (pending_creates.has(name)) return { success:false, error:'该 agent 正在创建中' };
pending_creates.add(name);
try { ...原有逻辑... } finally { pending_creates.delete(name); }
```
（占位集合与 `agent_processes` 分开，避免把 `undefined` 塞进进程表误导 `getAgentProcess`。）

**验证方式**
- 离线用例（`tools/core03_create_race_unit.mjs`）：注入假 `getServer`（延迟 50ms）+ 假 `spawn`，`Promise.all([createAgent(s), createAgent(s)])`，断言 `spawn` 只被调用 1 次、第二次返回 `success:false`；
- 真机：面板 1 秒内连点两次"创建"，`tasklist | findstr node` 里同名 bot 只有一个进程。

---

## 4. CORE-04（中）环境变量覆盖不转类型：`MAX_MESSAGES` 静默失效、`LOG_ALL=false` 反而开启落盘

**位置**：`mindcraft/src/mindcraft/main.js:42-75`；消费端 `agent/history.js:287-290`、`models/prompter.js:766-767`

**证据摘录**

```js
// main.js
42: if (process.env.MINECRAFT_PORT)  settings.port = process.env.MINECRAFT_PORT;          // 数字 → 字符串
46: if (process.env.MINDSERVER_PORT)  settings.mindserver_port = process.env.MINDSERVER_PORT;
64: if (process.env.BLOCKED_ACTIONS)  settings.blocked_actions = JSON.parse(process.env.BLOCKED_ACTIONS);
67: if (process.env.MAX_MESSAGES)     settings.max_messages = process.env.MAX_MESSAGES;   // "50"，不是 50
70: if (process.env.NUM_EXAMPLES)     settings.num_examples = process.env.NUM_EXAMPLES;
73: if (process.env.LOG_ALL)          settings.log_all_prompts = process.env.LOG_ALL;    // "false" 是 truthy
```

```js
// history.js
287:    get max_messages() {
288:        const v = settings.max_messages;
289:        return Number.isFinite(v) && v > 0 ? v : this._defaultMaxMessages;   // "50" ⇒ 不是有限数 ⇒ 回退 30
```

```js
// prompter.js
766:    async _saveLog(prompt, messages, generation, tag) {
767:        if (!settings.log_all_prompts)   // "false" 为真 ⇒ 跳过 return ⇒ 全量落盘
768:            return;
```

**触发场景**
操作者按 README/`Dockerfile` 习惯用环境变量覆盖配置：`MAX_MESSAGES=50 node main.js`、`LOG_ALL=false`。经 `get-settings` JSON 往返后仍是字符串（`agent/settings.js` 的 `setSettings` 只做浅拷贝）。

**后果**
- `max_messages` 被**静默忽略**（实际仍是 30）——"我明明调了 100"却看不到效果，且日志无任何提示；
- `LOG_ALL=false` / `LOG_ALL=0` / `LOG_ALL=no` **全部打开**全量 prompt 落盘（含玩家聊天原文、记忆摘要、模型输出），与用户意图相反：磁盘增长 + 敏感内容落 `logs/`（本仓历史上已因日志泄露出过事故，见 `models/_shared.js:353-358` 的注释）；
- `port` / `mindserver_port` 由数字变字符串，下游 `mc.ping({port})`、`http.listen(port)` 的类型行为依赖三方库宽容度（`mcserver.js` 无显式校验）。

**修复建议**
在 `main.js` 引入统一解析（白名单 + 类型），**不要**逐行裸赋值：

```js
settings.max_messages   = toInt(process.env.MAX_MESSAGES, settings.max_messages, 1, 1000);
settings.num_examples   = toInt(process.env.NUM_EXAMPLES, settings.num_examples, 0, 50);
settings.log_all_prompts= toBool(process.env.LOG_ALL, settings.log_all_prompts);   // 只认 1/true/yes/on
settings.port           = toInt(process.env.MINECRAFT_PORT, settings.port, 1, 65535);
```
布尔解析**直接复用** `utils/env_flags.js` 里已修好的白名单实现（`main.js:55` 的 `parseInsecureCoding` 就是同一模式的正确范例）——同一个坑已经踩过一次并修好，这里又留了一份。

**验证方式**
- 离线用例：`LOG_ALL=false` 下执行一次 `_saveLog`，断言未写文件；`LOG_ALL=1` 下断言写文件；
- `MAX_MESSAGES=10` 下构造 12 条 turns，断言 `save()` 后 `memory.json.turns.length < 12`；
- grep 断言：`main.js` 里不再出现 `settings.X = process.env.` 的裸赋值。

---

## 5. CORE-05（中）重连后重新注册失败只打日志 ⇒ bot "假在线"，收不到任何玩家消息

**位置**：`mindcraft/src/agent/mindserver_proxy.js:106-118`

**证据摘录**

```js
106:        this.socket.on('connect', () => {
107:            if (this.connected) return;
108:            this.connected = true;                       // ← 先认定"已连上"
109:            if (this._killTimer) { clearTimeout(this._killTimer); this._killTimer = null; }
110:            console.log('Reconnected to MindServer, re-registering agent...');
111:            this.socket.emit('get-settings', this.name, (response) => {
112:                if (response?.error) { console.error('Re-register failed:', response.error); return; }   // ← 到此为止
113:                setSettings(response.settings);
114:                this.socket.emit('connect-agent-process', this.name);
115:                this.login();
```

**触发场景**
mindserver 重启 / 短断后重连成功，但 `get-settings` 返回错误（该事件在服务端有多种拒绝分支：`identity-unbound`、`identity-only`、`rate_limited`、`not found`，见 `mindserver.js:2562-2578`）。重连时 `socket.data.agentName` 可能尚未恢复（新连接），因此 `identity-unbound` 是**很容易命中**的分支。

**后果**
- `connect-agent-process` / `login-agent` 都没发 ⇒ 服务端不认为这只 bot 在游戏里：`chat-message` 不再路由给它、面板 `in_game=false`、任务板心跳断；
- 而客户端 `this.connected === true`、`_killTimer` 已被清 ⇒ **120 秒看门狗也失效**：不会重试注册、也不会 `cleanKill` 重启；
- 结果：进程活着、WS 连着、日志只有一行英文 `Re-register failed: ...`，bot 永远"哑掉"，只能人工重启。这是最典型的"失败被当成成功"。

**修复建议**
- 注册失败要有**恢复路径**：`setTimeout(() => this._reregister(), backoff)` 重试（带次数上限），或直接 `this.agent.cleanKill('Re-register failed: ...')` 让父进程重拉（本仓对"起不来必须被看见"已有硬口径，见 `agent.js:425-443`）；
- `this.connected = true` 应推迟到**注册成功之后**（在此之前用独立状态 `registering`，看门狗不放行）；
- `response?.error` 分支必须 `console.error` 之外还有动作（当前只有日志）。

**验证方式**
离线用例：假 socket，`connect` 后让 `get-settings` 回 `{error:'identity-unbound'}`，断言 5s 内出现重试（或 cleanKill 被调用），并断言 `connected` 未被置 true。

---

## 6. CORE-06（中）取状态失败被当成"成功空状态"：缓存帧被清、面板标"新鲜"

**位置**：`mindcraft/src/agent/mindserver_proxy.js:271-279`（产生端）、`src/mindcraft/mindserver.js:3280-3290`（消费端）

**证据摘录**

```js
// agent 侧
271:        this.socket.on('get-full-state', (callback) => {
272:            try {
273:                const state = getFullState(this.agent);
274:                callback(state);
275:            } catch (error) {
276:                console.error('Error getting full state:', error);
277:                callback(null);            // ← 失败也用"正常 ack"回一个 null
278:            }
279:        });
```

```js
// mindserver 侧（1Hz 轮询）
3281:                const hit = Array.isArray(settled) ? settled.find((r) => r.name === name) : null;
3282:                if (hit?.ok) {                    // ← hit.ok 只表示"ack 回来了"，null 也算 ok
3283:                    agent.last_state = hit.state;  // ← 被 null 覆盖，之前的好帧丢了
3286:                    agent.last_state_at = now;
3287:                    agent.last_state_stale = false;   // ← 还标成"新鲜"
```

**触发场景**
`getFullState` 抛错（`bot.game` / `bot.time` / `inventory.slots` 在异常态下取不到，见 `full_state.js:78-101` 全是裸取），或 bot 刚死亡/重生的窗口。

**后果**
- **状态新鲜度撒谎**：`{...null}` 得到一个只有 `sampledAt/sampleStale` 的空对象，且 `sampleStale:false` ⇒ 前端所有字段显示 `-`，但用户以为这是"刚刚的真实状态"；
- 同时 `agent.last_state` 被 `null` 覆盖 ⇒ **下一轮超时的降级路径也没得回放**（`mindserver.js:3291-3299` 的 `else if (agent.last_state)` 分支永远走不到），一次失败把两轮都变成空；
- 与 `mindserver.js:3261-3268` 注释里"超时不发 error、沿用上一帧"的设计意图**直接矛盾**。

**修复建议**
- agent 侧：失败要**显式**表达，`callback({ error: String(...) })`（或 `{ ok:false, reason }`），不要用 `null`；
- 控制面：判据从 `hit?.ok` 改成 `hit?.ok && hit.state && typeof hit.state === 'object'`，否则走"沿用上一帧 + `sampleStale:true`"分支；
- `states[name]` 组装时对 `hit.state` 做白名单字段拷贝，避免 `null` 展开成空帧（同本仓"只做字段投影"的既有约定，见 `types.ts:80` 注释）。

**验证方式**
离线用例：让 `getFullState` 抛错，断言 `state-update` 里该 bot 的帧等于**上一次**真实帧且 `sampleStale === true`；再让 ack 完全超时，断言仍复用上一帧。

---

## 7. CORE-07（中）任务收场没有幂等闩：成功后每 300ms 重跑一次 `isDone()`

**位置**：`mindcraft/src/agent/agent.js:1251-1262`、`src/agent/tasks/tasks.js:478-489`

**证据摘录**

```js
// agent.js —— 由心跳每 300ms 调一次（heartbeat_loop.js:20 HEARTBEAT_INTERVAL_MS = 300），
// 且 handleMessage 开头也会调（agent.js:693）
1251:    async checkTaskDone() {
1252:        if (this.task.data) {
1253:            let res = this.task.isDone();
1254:            if (res) {
1255:                await this.history.add('system', `Task ended with score : ${res.score}`);
1256:                await this.history.save();
1260:                applyTaskEnd(this, res, { onAction: (d) => console.log(...) });
```

```js
// tasks.js
482:        if (res && res.valid) {
483:            // Find all the agents and clear their inventories
484:            for (let agent of this.available_agents) {
485:                this.agent.bot.chat(`/clear ${agent}`);     // ← 每次 isDone() 都广播一遍
486:            }
488:            this.teammatesMissingSince = null;
489:            return {"message": 'Task successful', ...};
```

**触发场景**
任务成功 / 超时 / 缺同伙后，`applyTaskEnd` 走 `killAll()`（`serverProxy.shutdown()` 是**异步且不等待**，见 `mindserver_proxy.js:406-408`）或 `cleanKill()`；进程真正退出需要数十毫秒到数秒（`init_agent.js:118-137` 还有 4 次有界 RPC）。这期间心跳继续，`isDone()` 继续返回真值。

**后果**
- 每 300ms 对所有同伴广播一次 `/clear <name>`：Minecraft 聊天刷屏 / 服务器命令风暴（`/clear` 还是**唯一绕过** `sendSlashCommand` 白名单的直接 `bot.chat`，见 `agent.js:1053-1070` 注释；此处虽属"本意"，但失控重放同样不该有）；
- `history.add` + `history.save` 每拍一次（落盘 churn），叠加 `capSize` 的多次 `JSON.stringify`；
- `applyTaskEnd` 的观测钩子与 `killAll` 每拍重放（服务端虽有 `taskModeShutdownFired` 幂等，见 `mindserver.js:2926-2933`，但 agent 侧仍是无谓重复）；
- 附带性能问题：`validator.validate()`（建造校验器会扫方块体积）**每 300ms 跑一次**，与"心跳只用轻量工作"的设计相悖。

**修复建议**
- `Task` 增加 `_ended` 闩（或 `checkTaskDone` 里加 `if (this._taskEndApplied) return;`），首次判定后置位，后续直接返回；
- `/clear` 只在一个"一次性收尾"函数里发，不放在 `isDone()` 这种**纯判定/被高频调用**的方法里（当前把副作用写进判定函数，是这条缺陷的根因）；
- 校验器做节流：心跳里 500ms/1s 一次足够，或让 `isDone({ cheap: true })` 跳过全量校验。

**验证方式**
离线用例：假 agent + 假 validator（`validate()` 计数），连调 `checkTaskDone()` 5 次，断言 `bot.chat` 只被调用 1 次（每个同伴 1 次）、`killAll`/`cleanKill` 只被调用 1 次。

---

## 8. CORE-08（中）`handleMessage` 并发重入无互斥 ⇒ 同一回合被开两次

**位置**：`mindcraft/src/agent/conversation.js:93-131`（监控定时器）、`agent/agent.js:692`（`handleMessage` 入口，无串行化）

**证据摘录**

```js
// conversation.js 每秒一拍，且刚把等待时间翻倍
103:            if (this.awaiting_response && agent.isIdle()) {
104:                wait_time += delta;
105:                if (wait_time > this.wait_time_limit) {
106:                    agent.handleMessage('system', `... hasn't responded ...`, null, { internal: true });   // 未 await
107:                    wait_time = 0;
```

```js
// 玩家聊天路径（同一时刻可以进）
473:                    let translation = await handleEnglishTranslation(message);
474:                    this.handleMessage(username, translation);                                            // 未 await
```

**触发场景**
别的 bot 半天不回（`awaiting_response` 一直为真），监控拍子到点发起"你该回一句"的回合；同时玩家在游戏里说话。两个 `handleMessage` 并发：
- 各自 `history.add` 交错；各自跑 `promptConvoResult`；
- 只有模型层有"被新消息取代"的丢弃逻辑（`prompter.js:331-335/387-393`，判据是 `most_recent_msg_time`），而**命令执行路径没有**：两个回合都能 `await executeCommand(...)` ⇒ 同一条 `!collectBlocks` 可能被执行两次（双倍动作、双倍 API 花费）；
- `max_responses` 预算各自独立计，`used_command` 各自独立，`self_prompter` 的 `no_command_count` 也会错乱。

**后果**
重复命令执行（最坏情况：两次 `!newAction` 同时改世界）、history 交错导致上下文自相矛盾、面板动作标签跳变。

**修复建议**
在 `Agent` 上加一个回合闸（不用重写调度）：

```js
async handleMessage(...) {
  if (this._turnBusy) { /* 合并进队列或直接丢弃并记一笔 */ return false; }
  this._turnBusy = true;
  try { ...原逻辑... } finally { this._turnBusy = false; }
}
```
若担心"丢弃玩家消息"，最小做法是**只对内部回合加闸**（`opts.internal === true` 且 `_turnBusy` ⇒ 跳过本轮，下一拍再来），玩家消息不丢。

**验证方式**
离线用例：并发两次 `handleMessage('system', ..., {internal:true})`，用假 prompter 记录请求数，断言命令只执行 1 次；真机：让另一个 bot 长时间不回，同时玩家说话，观察动作标签不闪。

---

## 9. CORE-09（中）`writeFileSync` 的第三参被写成回调：死代码 + 丢真因

**位置**：`mindcraft/src/models/prompter.js:149-155`（在 `Prompter` 构造函数内）

**证据摘录**

```js
149:        mkdirSync(botDir, { recursive: true });
150:        writeFileSync(path.join(botDir, 'last_profile.json'), JSON.stringify(this.profile, null, 4), (err) => {
151:            if (err) {
152:                throw new Error('Failed to save profile:', err);   // ① 回调永不执行 ② 第二参被丢弃
153:            }
154:            console.log("Copy profile saved.");                    // ③ 永不打印
155:        });
```

**触发场景**
每次 agent 启动都会走这里（`agent.js:195` `new Prompter(...)`）。

**后果**
- `fs.writeFileSync` 的第三参是 `options`，传函数会被当作空对象展开 ⇒ **回调永不执行**：成功日志不出现（排障时以为没写出 profile）、失败时也没有这段定制处理；
- 真失败（磁盘满 / 目录只读 / 杀软锁文件）会**同步抛出**，冒出 `new Prompter()` → `agent.start()` → `init_agent.js:153` 的 catch → `process.exit(1)` ⇒ 这只 bot 起不来，而日志里只有 `Failed to start agent process:` + 原始 `EACCES/ENOSPC`，**没有**"是写 last_profile.json 失败"这层信息；
- `new Error('Failed to save profile:', err)` 的第二参在 `Error` 构造器里被忽略 ⇒ 即便回调真的跑了也丢掉 `err`。

**建议修复**
改成同步 try/catch（与文件其它地方的"写盘失败不带走进程"口径一致，见 `history.js:344-400`）：

```js
try {
    writeFileSync(fp, JSON.stringify(this.profile, null, 4));
} catch (e) {
    console.warn(`[profile] 写 last_profile.json 失败（不影响启动）: ${e?.message ?? e}`);
}
```

**验证方式**
静态：`grep -n "writeFileSync" src/models/prompter.js` 后确认无回调形态；离线用例：把 `botDirOf` 指到只读目录，断言不抛、有一条 warn。

---

## 10. CORE-10（中）`get-memory` 绕过 `botsRootOf()` 且 `bytes` 用字符数冒充字节数

**位置**：`mindcraft/src/agent/mindserver_proxy.js:349-366`（关键行 354、362）；对照 `agent/history.js:64`

**证据摘录**

```js
// proxy.js
352:                const name = bot?.username || bot?.entity?.name || this.agent?.name || 'agent';
354:                const p = `./bots/${name}/memory.json`;        // ← 硬编码相对路径
356:                const raw = fs.readFileSync(p, 'utf8');
362:                    bytes: raw.length,                          // ← 字符数，不是字节数
```

```js
// history.js（真正的写入方）
64:        this.memory_fp = `${botsRootOf()}/${this.name}/memory.json`;   // ← 唯一可取处，可被 MC_BOTS_ROOT 覆盖
```

**触发场景**
设置了 `MC_BOTS_ROOT`（`bot_paths.js` 明确支持；`docs`/`tools` 里的真机验收脚本就设它）后，`history.save()` 写 `$MC_BOTS_ROOT/<name>/memory.json`，而面板读的是 `./bots/<name>/memory.json` ⇒ 读到的是**旧文件或不存在**。

**后果**
- 面板"记忆"面板显示的内容与 bot 实际记忆**不是同一份**，且头部还写着"路径/字节数"，看起来像权威数据（典型的"stale state 被当最新使用"）；
- `bytes: raw.length` 对中文记忆低估约 3 倍（`history.js:410-414` 已专门修过同类问题：落盘按 UTF-8 字节、判据不能按字符），面板上的"20KB 上限"对照因此失真。

**修复建议**
- 路径：`import { botsRootOf } from './library/bot_paths.js'`，用 `${botsRootOf()}/${name}/memory.json`；
- 名字：与 `History` 用同一个身份来源（`this.agent?.name` 或 `history.name`），别用 `bot.username` 拼路径（两者在多处被有意区分，见 `agent.js:319-323`）；
- 字节：`Buffer.byteLength(raw, 'utf8')`，与 `capSize` 的 `LIMIT = 20*1024` 同口径。

**验证方式**
离线用例：设 `MC_BOTS_ROOT=tmp/x`，`history.save()` 后调 `get-memory` 回调，断言 `path` 命中 tmp 目录且 `bytes === Buffer.byteLength(raw)`。

---

## 11. CORE-11（中）面板"任务指示"恒为真/恒为 null；`this.task_id` 是死字段

**位置**：`mindcraft/src/agent/mindserver_proxy.js:337`；`src/agent/tasks/tasks.js:408-412`（另 `models/prompter.js:771` 同源）

**证据摘录**

```js
// proxy.js
337:                    task: agent.task ? { present: true, name: agent.task.task_id || null } : { present: false },
```

```js
// tasks.js —— 构造函数只赋 data / task_data / task_type，从未赋 this.task_id
267:    constructor(agent, task_data, taskStartTime = null) { ... }
291:            this.task_type = this.data.type;
...
408:    resetHellsKitchenProgress() {
409:        if (this.task_id && this.task_id.endsWith('hells_kitchen')) {   // ← 恒 false
410:            hellsKitchenProgressManager.resetTask(this.task_id);
```

**触发场景**
任何一次 `get-task-state` 调用（面板"她现在在干什么"卡片）。

**后果**
- `agent.task` 在 `agent.start()` 里**总会**被赋值（`agent.js:315` `this.task = new Task(...)`），即使 `settings.task` 为空 ⇒ `present` 恒为 `true`；
- `agent.task.task_id` 从未赋值 ⇒ `name` 恒 `null`。合起来：面板永远显示"有任务，但不知道是什么"。这与 `types`/契约直觉（"有无任务"应看 `task.data !== null`）不一致；
- `resetHellsKitchenProgress()`（唯一用到 `this.task_id` 的方法）是**死代码**，调用它什么都不做——如果将来有人真用它"重置进度"，会得到静默无效；
- 同源影响 `prompter.js:771` 的 `let task_id = this.agent.task.task_id;` ⇒ 日志里永远走"无 task_id"分支（全量 prompt 日志里缺任务归属，事后无法按任务对账）。

**修复建议**
- `Task` 构造函数补 `this.task_id = task_data?.task_id ?? null;`（一处修好，三处受益）；
- `get-task-state` 改成 `present: !!agent.task?.data`，`name: agent.task?.task_id ?? null`；
- 顺带：`task` 字段建议同时给出 `type`（`task_type`）与 `startedAt`（`taskStartTime`），面板才能显示"跑了多久"。

**验证方式**
离线用例：无 `settings.task` 时 `get-task-state` 回调 `task.present === false`；有任务时 `name === data.task_id`；`grep -c "this.task_id =" tasks.js` 从 0 变 1。

---

## 12. CORE-12（中）`mcserver.getServer`：没有数字版本号时 `null.startsWith` 崩；MOTD 解析无守卫

**位置**：`mindcraft/src/mindcraft/mcserver.js:157-158`（崩溃点）、`45`（MOTD）、`125-167`（整体）；错误被 `mindcraft.js:84-90` 吞掉

**证据摘录**

```js
// serverInfo(): 版本号靠正则抽，抽不到就是 null
36:            const match = String(version).match(/\d+\.\d+(?:\.\d+)?/);
37:            const numericVersion = match ? match[0] : null;
...
45:                name: response.description.text || 'No description provided.',   // ← description 可能是字符串/null

// getServer(): auto 时把 null 当版本用
152:    if (version === "auto")
153:        serverVersion = server.version;          // ← 可能是 null
157:    const isSupported = mc.supportedVersions.some(v =>
158:        serverVersion === v || (serverVersion.startsWith(v) && ...));   // ← null.startsWith ⇒ TypeError
```

**触发场景**
服务器 MOTD 版本串不含数字（代理/自定义 motd/`velocity` 前置层常见）且 `settings.minecraft_version = "auto"`；或 MOTD 为纯字符串（协议允许 `description` 是 string）。

**后果**
- `TypeError: Cannot read properties of null (reading 'startsWith')` 被 `mindcraft.js:84-90` 的 `catch` 吞成一行 `Error getting server:`，然后 `settings.minecraft_version = null` **继续连**——真正的"版本判定没做成"这一事实被伪装成"连接警告"，后续 mineflayer 会以更晦涩的方式失败（或连上错误的协议版本）；
- `response.description.text` 在 `description` 为 `null`/`undefined` 时于 `mc.ping` 回调内抛 ⇒ 那是**事件回调**，异常无人接 ⇒ 可能触发 uncaughtException（控制面有兜底，但这条 promise 会永远 pending，`getServer` 等 1s 超时后返回 null）；
- `serverInfo` 的 `timeoutId` 只在 ping 回调里 `clearTimeout`，若回调来的晚于 timeout，Promise 已 resolve(null)，随后 `resolve(serverInfo)` 是空操作——行为正确但没有日志，另一处"静默降级"。

**修复建议**
```js
const sv = String(serverVersion ?? '');
if (!sv) throw new Error(`无法确定服务器版本（MOTD 版本串=${JSON.stringify(version)}）；请在 settings 里显式写 minecraft_version`);
if (!mc.supportedVersions.some(v => sv === v || (sv.startsWith(v) && sv.charAt(v.length) === '.'))) { ... }
```
并把 `response.description?.text ?? 'No description provided.'`（外加 `typeof description === 'string'` 分支）；`getServer` 的失败在 `createAgent` 里应区分"探测失败但用户显式指定了版本（可继续）"与"auto 且探测失败（必须拒绝）"。

**验证方式**
离线用例：mock `mc.ping` 回 `{ version:{name:'Velocity'}, description:{text:'hi'} }`，调 `getServer(host, port, 'auto')`，断言抛出可读错误而不是 `null.startsWith`；再 mock `description:'hi'` 断言不抛。

---

## 13. CORE-13（低）`wait_time_limit` 无限翻倍，"对方没回应"的催prompt 会永久失效

**位置**：`mindcraft/src/agent/conversation.js:103-109`

**证据摘录**

```js
105:                if (wait_time > this.wait_time_limit) {
106:                    agent.handleMessage('system', `... hasn't responded in ${this.wait_time_limit/1000} seconds ...`);
107:                    wait_time = 0;
108:                    this.wait_time_limit*=2;        // ← 30s→60→120→…→∞，无上限
```

**后果**
`awaiting_response` 持续为真时（例如另一个 bot 已经卡死/在长动作里），`wait_time_limit` 指数增长且无 cap：几小时后阈值达到小时级，"她该回一句了"的提示事实上不再发生，会话就静默挂着（而 `_startMonitor` 的断线分支仍靠 10s 定时器，二者节奏不一致）。`awaiting_response` 只在 `_clearMonitorTimeouts` 里复位。

**修复建议**
`this.wait_time_limit = Math.min(this.wait_time_limit * 2, 5 * 60_000)`，并在提示里给出"要么回一句、要么结束会话"的明确指令（`endConversation` 已有能力）。

**验证方式**
离线用例：注入可推进的时钟，连续触发 10 次，断言 `wait_time_limit` 不超过上限。

---

## 14. CORE-14（低）会话分支 `routeResponse` 漏传 `{ internal }`，与"所有调用点都显式传"的自述相反

**位置**：`mindcraft/src/agent/agent.js:923-926`；对照 `agent.js:975` 注释

**证据摘录**

```js
923:            else { // conversation response
924:                this.history.add(this.name, res);
925:                this.routeResponse(source, res);            // ← 缺 opts.internal
926:                break;
```

```js
975: *   现在内部来源只认调用方显式传的 `{ internal: true }`（来自 `handleMessage` 的
976:     *   `opts.internal`）。所有调用点都已显式传，不再有名字分支。
```

**后果**
`routeResponse` 的"内部回合改投给 last_sender"能力（`agent.js:985-990`）在这一条路径上失效：自提示/死亡/会话超时等内部回合若最终走到了"会话分支"（`containsCommand` 为假，直接当聊天回），回复会被 `openChat` 广播而不是回给上一位说话者——玩家视角是"bot 答非所问地对着空气说话"。同一函数里 881/889/895 三处都传了，只有 925 没传 ⇒ 兼容性回归而非有意设计。

**修复建议**
`this.routeResponse(source, res, { internal: is_internal });`（与同函数其它三处一致）；并在注释里保留"调用点必须显式传"的约束，加一条 grep 断言。

**验证方式**
离线用例：假 convoManager + 假 bot，`last_sender='Zeh'`，走会话分支，断言 `bot.whisper('Zeh', ...)` 被调用而不是 `bot.chat(...)`。

---

## 15. CORE-15（低）启动期 `JSON.parse` 与逐 profile 创建均无兜底 ⇒ 半套启动

**位置**：`mindcraft/src/mindcraft/main.js:27-39`、`48-50`、`64-66`、`76-82`、`87-91`

**证据摘录**

```js
31:    let tasks = JSON.parse(readFileSync(args.task_path, 'utf8'));   // 文件缺失/坏 JSON ⇒ 抛
33:        settings.task = tasks[args.task_id];
34:        settings.task.task_id = args.task_id;                     // id 不存在 ⇒ TypeError（tasks[id] 为 undefined）
48: if (process.env.PROFILES && JSON.parse(process.env.PROFILES).length > 0) {   // 非法 JSON ⇒ 抛（且解析两次）
65:    settings.blocked_actions = JSON.parse(process.env.BLOCKED_ACTIONS);
87: for (let profile of settings.profiles) {
88:     const profile_json = JSON.parse(readFileSync(profile, 'utf8'));   // 任一 profile 坏 ⇒ 整轮中断
90:     Mindcraft.createAgent(settings);
91: }
```

**触发场景**
运维脚本传错 `--task_path` / `--task_id`、`PROFILES`/`BLOCKED_ACTIONS` 环境变量写错、`profiles[]` 里某一个文件被删。

**后果**
- 抛在**模块顶层**（非 async）：Node 打印堆栈后退出，用户看到的是 `SyntaxError`/`ENOENT` 而不是"你的 task_id 不存在"；
- 更糟的是 `87-91`：循环到第 N 个 profile 才失败时，前 N-1 个 agent **已经 spawn 起来**，而 `Mindcraft.init()` 起的 mindserver 也还在 ⇒ 留下"起了一半"的进程组，需要人工清理（`shutdownAndWait` 没有被调用）。

**修复建议**
- `--task_id` 不存在时显式报错：`if (!tasks?.[args.task_id]) throw new Error(\`task_id "${args.task_id}" 不存在于 ${args.task_path}\`)`；
- 每个 `JSON.parse(readFileSync(...))` 包 try/catch，转成人话（哪个文件、哪一行）；
- profile 循环内单个失败 `continue` 并汇总（或全部解析成功后再统一创建），任一致命错误时先 `await Mindcraft.shutdownAndWait({ exitAfter:false })` 再退出。

**验证方式**
手工三条命令各跑一次（坏 task_id / 坏 PROFILES / 缺一个 profile 文件），断言输出是人话且不残留 node 子进程（`tasklist`）。

---

## 16. CORE-16（低）1Hz 状态轮询的兜底定时器从不 clear

**位置**：`mindcraft/src/mindcraft/mindserver.js:3270-3277`（关键行 3273）

**证据摘录**

```js
3270:            const settled = await Promise.race([
3271:                round,
3272:                new Promise((resolve) => {
3273:                    const t = setTimeout(() => resolve(null), 6000);
3274:                    // 不因为这个兜底计时器让进程退不掉
3275:                    try { t.unref?.(); } catch { /* ignore */ }
3276:                }),
3277:            ]);
```

**后果**
正常路径下 `round` 先 resolve，但这个 6s 定时器**不会被 clear**：每秒新建一个、活 6 秒 ⇒ 稳态常驻 ~6 个待触发定时器 + 每秒一次的 GC 压力（对一只 bot 无所谓，对 10 只 bot 的面板进程是可观测的抖动）。`unref()` 只保证不阻止退出，不减少回调执行。

**修复建议**
```js
let t;
const timeoutP = new Promise((r) => { t = setTimeout(() => r(null), 6000); t.unref?.(); });
try { return await Promise.race([round, timeoutP]); } finally { clearTimeout(t); }
```

**验证方式**
离线用例：注入假计时器，跑 3 轮轮询，断言 `setTimeout` 创建数 === `clearTimeout` 数。

---

## 17. CORE-17（低）`_handleDeath` 对 `bot.entity` 无守卫，且死亡坐标可能与当前位置同引用

**位置**：`mindcraft/src/agent/agent.js:548-570`（关键行 548、553、569）

**证据摘录**

```js
548:        const death_pos = this.bot.entity.position;      // ← bot.entity 可能为 undefined
553:            this.memory_bank.rememberPlace('last_death_position', death_pos.x, death_pos.y, death_pos.z);
...
568:        const dist = death_pos
569:            ? Math.round(this.bot.entity.position.distanceTo(death_pos))   // ← 同一对象时恒 0
570:            : null;
```

**触发场景**
死亡事件在实体尚未就绪/已被卸载的窗口到达（`playerDeath` 插件事件与 `messagestr` 兜底两条路径都可能早于 `bot.entity` 的重新赋值）；或 mineflayer 复用同一个 `Vec3` 对象原地更新坐标。

**后果**
- `bot.entity` 为 `undefined` ⇒ `TypeError` 抛在 `bot.on('playerDeath')` 回调里 ⇒ 死亡处理整体失效（位置没记、`onDeath` 没跑、模型收不到"你死了"）且是**未捕获异常**（agent 进程无兜底，见 CORE-02）；
- 若 `position` 是原地更新的同一对象：`distanceTo(death_pos)` 恒为 0 ⇒ 建议文案永远说"就在 0 格内，直接调 `recoverDeathItems`"，把 bot 引向错误决策（`568-575` 的分支设计因此形同虚设）。此条**需实测确认** mineflayer 版本行为，故定低。

**修复建议**
- 入口守卫：`const ent = this.bot?.entity; if (!ent?.position) return;`
- 坐标**立刻拷贝成纯数字**：`const death_pos = { x: ent.position.x, y: ent.position.y, z: ent.position.z };`，后续 `rememberPlace/rememberSite/distanceTo` 都用这份快照（`rememberPlace` 已按分量取值，安全；`landmarks.rememberSite` 传的是对象引用，需一并改）。

**验证方式**
离线用例：假 bot 无 `entity` 时调 `_handleDeath`，断言不抛且 `onDeath` 未被误调；再把 `position` 变更后断言记录下来的坐标仍是死亡时的值。

---

## 附录 A：复核后**不列为**本轮缺陷的点（避免与其它队员重复上报）

| 点 | 位置 | 结论 |
|---|---|---|
| `ActionManager` 启动票 / `executing` 竞态（BOT-002） | `agent/action_manager.js:324-441` | 已修：票在第一个 `await` 前登记、认领段无 await 间隙，`maxConcurrent=2` 的问题已消除 |
| 迟到模型结果 / 取消序号（t4、A5-1） | `agent/agent.js:800-863`、`action_manager.js:235-282` | 已修：`status=cancelled` + `operationId` 代次 + `cancelEpoch` 三重判据齐备 |
| `history.save()` 抛错打挂进程（R6 #13） | `agent/history.js:344-400` | 已修：原子写 + 不向上抛 + `saveError`；`saveMemoryQuietly()` 另有一层 |
| 摘要并发覆盖 memory（BOT-007） | `agent/history.js:122-131` | 已修：`_summaryChain` 串行化 |
| 心跳循环一次异常即死（第32条） | `agent/library/heartbeat_loop.js:52-66` | 已修：try/catch 隔离 + 不 rethrow（接线在 `agent.js:1150-1154`） |
| `create-agent` 畸形 settings 打挂控制面（R4 S1#5） | `mindcraft/mindserver.js:2434-2532` | 已修：`validateSettingsShape` + `ack()` 安全化；但**并发双开**仍缺（见 CORE-03） |
| `destroyAgent` 未确认退出就删表（R4 S1#4） | `mindcraft/mindcraft.js:168-195` | 已修：`stopAndWait` + 未确认则保留条目 |
| 状态轮询"永久不停 / 重复订阅"（R4 S2#10） | `mindcraft/mindserver.js:3206-3240` | 已修：幂等订阅 + 归零停表；但**兜底定时器泄漏**仍在（CORE-16） |
| 桥接契约 `FullState` 字段 | `agent/library/full_state.js` vs `web/src/api/types.ts:13-44` | 字段名/类型**一致**（`position/dimension/gamemode/health/hunger/biome/weather/timeOfDay/timeLabel`、`action.{current,kind,isIdle}`、`inventory.equipment.{5}`、`nearby.*`、`facing`、`lastFailure`）。额外字段 `sampledAt/sampleStale` 属于向后兼容新增，前端可选消费，不算破坏 |
| `TerrainResult` 契约 | `agent/mindserver_proxy.js:253-265` vs `types.ts:48-61` | 一致（`bbox/origin/dtype/count/pos/types/fails/lod/mode/ms`） |
| `agents-status` 契约 | `mindcraft/mindserver.js:3195-3205` vs `types.ts:4-9` | 一致（`name/in_game/viewerPort/socket_connected`） |

## 附录 B：建议的修复批次

1. **第一批（会打挂进程，改动小）**：CORE-01、CORE-02（逐点 catch + `installCrashGuards` 给 agent 进程）、CORE-17 入口守卫；
2. **第二批（状态正确性，改动中等）**：CORE-05、CORE-06、CORE-11、CORE-10、CORE-09、CORE-14；
3. **第三批（并发与幂等，需设计）**：CORE-03（占位锁）、CORE-07（收尾闩 + 副作用出判定函数）、CORE-08（回合闸）；
4. **第四批（配置/运维健壮性）**：CORE-04、CORE-12、CORE-15、CORE-13、CORE-16。

每条修复都应附带"离线用例 + 一条 grep 断言"，本仓 `tools/*.mjs` 已有成熟的离线用例范式（如 `agent_heartbeat_unit.mjs`、`agent_process_backoff_unit.mjs`），建议沿用同一目录与命名。

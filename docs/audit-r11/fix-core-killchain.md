# R11 修复记录 · 进程杀伤链（CORE-01 / CORE-02 / CORE-03）

- **任务**：`t3 — 进程杀伤链：CORE-01/02/03`（依据 `docs/audit-r11/00-全局扫描报告.md` §2 P0-5/6/7）
- **写域（只改这 4 个文件）**：
  - `mindcraft/src/agent/agent.js`
  - `mindcraft/src/agent/conversation.js`
  - `mindcraft/src/agent/commands/index.js`
  - `mindcraft/src/mindcraft/mindcraft.js`
- **未做**：`git commit` / `git push`；未跑任何 `-Apply` / 写生产存档的脚本；未启动真实 bot、未连真实服务器。
- **diff 规模**：4 files changed, 388 insertions(+), 78 deletions(-)
  （`agent.js +129/-?`、`conversation.js +147/-?`、`commands/index.js +42`、`mindcraft.js +148/-?`；绝大部分是解释性注释，见各节"为什么"）
- **一句话结论**：三条杀伤链的**每一环**都堵上了，且**都是"逐点修 + 兜底"两件一起做**，不是只加网：
  ① 已知会抛的点不再抛（CORE-01）；② 每处 async 裸调用都显式接住，外加 agent 子进程的 process 级兜底（CORE-02）；
  ③ 创建同名 bot 的检查与 spawn 之间有了同步占位锁（CORE-03）。

---

## 0. 杀伤链总览（修前 → 修后）

缺陷本体的形态是一条链，三段各属一个 ID；**只修其中一段都还会被打死**：

```
!stfu / 任一命令内部抛
   └─(CORE-01) command.perform 抛 → commands/index.js 的 try/**finally**（无 catch）→ reject
      └─(CORE-02) handleMessage reject → agent.js 的**裸调用**（写在 try 里也是假保护）
         └─(CORE-02 缺失) agent 子进程**没有任何** unhandledRejection 兜底
            └─ Node 24 默认 unhandled-rejections=throw ⇒ **整个 agent 进程被带走**
               └─ 父进程按"起不足 10s"退避重启 ⇒ 玩家看到 bot 反复上下线
                  （日志里通常只剩一行 warning，最容易被误判成网络问题）
```

修后：每一环都断开，且**同一秒内就算有漏网的一次，进程也活着并把栈留在日志里**。

---

## 1. CORE-01 — `endConversation` / `endAllConversations` 的空值崩溃 + `commands` 的 try/finally

### 1.1 缺陷复核（与 `verify.md` 逐字一致）

`git show HEAD:mindcraft/src/agent/conversation.js`（原第 254-259 行）：

```js
endConversation(sender) {
    if (this.convos[sender]) {
        this.convos[sender].end();
        if (this.activeConversation.name === sender) {   // ← activeConversation 可能是 null
```

关键事实：`convos` 里的条目**结束之后仍然留着**（`end()` 只把 `active` 置 false），
而 `activeConversation` 只在"某条会话被激活"时非空。
⇒ **「≥2 个会话 且 当前没有活跃会话」这个组合必然在第 2 个会话上抛
`TypeError: Cannot read properties of null (reading 'name')`** —— 而 `!stfu` 走的正是
`endAllConversations()`（`agent.js` 的 `shutUp` → `endAllConversations()`），
即在真实使用中**稳定可复现**，不是理论风险。

`commands/index.js`（原 `:534-539`）是 `try/finally`、**没有 catch** ⇒ 上面那个 TypeError 直接变成
`executeCommand` 的 rejection ⇒ 进 CORE-02 那条链。

### 1.2 改动

| # | 文件:行（改后） | 改动 |
|---|---|---|
| 1 | `conversation.js:316-340` | `endConversation()`：补 `activeConversation` 判空守卫（判据本身一字未改，只补 `&&`）；无对应会话时**返回 `false`**（原来静默什么都不做，调用方看不出"没结束任何东西"）；`convo.end()` 自身抛错也**不外抛**（一个会话的落盘失败不许连累别的会话） |
| 2 | `conversation.js:353-376` | `endAllConversations()`：**每个会话独立兜错**（`for...of Object.keys(...)` + 逐会话 `try/catch`），循环一定跑完；返回 `{ended, failed}` 便于用例/调用方断言"都处理到了"；自提示状态检查也包了 try/catch |
| 3 | `commands/index.js:558-582` | `try/catch/finally`：命令内部错误**转成一行可读结果返回模型**，不再外抛；`finally` 仍无条件还原 `agent.command_author` |
| 4 | `commands/index.js:475-483` | 新增 `commandFailureLine(commandName, err)`：把失败压成**单行**（`\s+` 连换行一起压掉、截断 200 字符、`unknown error` 兜空），格式 `Command !xxx failed: <原因> — the bot is still running; ...` |

**为什么必须"转成一行结果"而不是"只 catch 了事"**：返回值会原样进模型下一轮的上下文。
只 catch 会让模型以为命令成功了、接着按错状态往下做（症状从"进程崩"变成"空转"）；
换行则会把一条结果在提示词里变成多条，模型容易读成新指令。两件事都在 `commandFailureLine` 里定死了。

**`for (const sender in ...)` → `for (const sender of Object.keys(...))`**：原型链上的键
（`constructor` 之类）不会被当成会话名 —— 与 `mindserver.js` 里 `R6 #25` 同一类加固。

---

## 2. CORE-02 — 7 处 async 裸调用 + agent 子进程 process 级兜底

### 2.1 分工（这次是"两件都做"，不是二选一）

- **逐点接住** = 修根因：错误有归属、有标签、消息不丢；
- **process 级兜底** = 网：只保证漏掉的那一次不打死进程，并把**完整栈**留在日志里。

> 只做兜底不做逐点 ⇒ 症状从"进程死"退化成"静默丢消息"，更差（`core.md` §2 明文）。

### 2.2 逐点接住（本单写域内的 6 处 + 顺手补 1 处）

新增两个**入口**（一处 `agent.js`、一处 `conversation.js`），语义一致：接 promise、记栈、不 kill：

| 入口 | 位置 | 说明 |
|---|---|---|
| `Agent#guardTurn(label, run)` | `agent.js:1272-1287` | 传 **thunk**（不是 promise）⇒ "调用本身同步抛"也落在同一个 catch 里；只记日志、**不 cleanKill**（一条消息没答上不该重启整只 bot） |
| `_safeTurn(label, run)`（模块内） | `conversation.js:51-64` | 与 `operationCallOpts` 同样的理由**刻意重复一份**：本文件不能反向依赖 `agent.js` 的方法（离线用例里 `agent` 常是假对象） |

| # | 报告位置（原） | 改后位置 | 处理 |
|---|---|---|---|
| ① | `agent.js:473-475` `respondFunc` 内的 `this.handleMessage(...)`（**写在 try 里 = 假保护**） | `agent.js:548` | `this.guardTurn('聊天回合（玩家发言）', () => this.handleMessage(username, translation))` |
| ② | `agent.js:592` `_handleDeath()` 内 `this.handleMessage('system', ...)` | `agent.js:672-679` | `guardTurn('死亡提示回合', ...)` |
| ③ | `agent.js:1133-1136` idle 回调 `this.actions.resumeAction()` | `agent.js:1218` | `guardTurn('idle 恢复动作', () => this.actions.resumeAction())` |
| ④ | `conversation.js:106`（`setInterval` 内） | `conversation.js:143` | `_safeTurn('会话超时催prompt', ...)` |
| ⑤ | `conversation.js:124`（`setTimeout` 内） | `conversation.js:162` | `_safeTurn('对方掉线提示回合', ...)` |
| ⑥ | `conversation.js:383` `_handleFullInMessage()` 内 | `conversation.js:478` | `_safeTurn('bot 间对话回合', ...)` |
| 补 | `agent.js:562` `bot.on('chat')` 里裸调 `respondFunc(username, message)`（报告未列，同类同链） | `agent.js:565` | `guardTurn('聊天回合（公频）', ...)`；`respondFunc` 内部虽有 try/catch，但"以后有人在 try 之前加一行会抛的代码"就是一次 unhandled rejection，成本一行 |
| 补 | `conversation.js:57` `Conversation.end()` 里裸调 `agent.history.add(...)`（async；CORE-01 的收尾路径正好经过它） | `conversation.js:92` | `_safeTurn('会话记录落盘', ...)` |

### 2.3 第 ⑦ 处：**交由 control-plane 处理**（不在本单写域）

| 项 | 值 |
|---|---|
| 文件 | `mindcraft/src/agent/mindserver_proxy.js`（归 `control-plane`） |
| 原始行号（`verify.md` 口径） | `:138-144` |
| 当前行号（并行改动后已漂移） | **`:159-165`**：`socket.on('send-message', (data) => { try { this.agent.respondFunc(data.from, data.message); } catch (error) { ... } })` |
| 问题 | `respondFunc` 是 `async`，它的**拒绝不会进这个 catch** ⇒ 假保护；同一类杀伤链的第 7 个出口 |
| 建议修法 | `void this.agent.respondFunc(...).catch(e => console.error('[proxy] bot 间消息回合失败（已兜住）:', e))`；或等 `agent.guardTurn` 可用时调它（`Agent` 实例上已有该方法） |
| 本单为何不改 | 任务书写明"`mindserver_proxy.js` 不归你"；改它等于跨写域并发改同一文件 |

**离线用例已把这条记录成"仍然裸着"的断言**（`tmp/r11_core02_03_guards_unit.mjs` 的"记录项（不修）"），
control-plane 改完后那条断言会变成"已接住"，届时把断言方向翻过来即可。

### 2.4 process 级兜底（agent 子进程）

- 新增 `export function installAgentCrashGuards({ exitOnUncaught, proc })`：`agent.js:74-100`
  - `unhandledRejection` → 记**栈**（`err.stack`，不是只有 message）；
  - `uncaughtException` → 记栈；默认**不退出**（与 `mindserver.js:558-590` 的 `installCrashGuards` 同构）；
  - 严格模式开关 `AGENT_EXIT_ON_UNCAUGHT=1` ⇒ `exit(1)`（退出码 1 = 父进程会退避重启，语义与控制面一致）；
  - **幂等按进程对象判**（`WeakSet<proc>`）⇒ 离线用例可以拿假 `EventEmitter` 验一遍，不会把"真 process 已装过"提前占掉。
- **装在哪、为什么**：`agent.js:106-111`，**模块求值期**（不是构造函数里）。
  `process/init_agent.js` 的第 1 条 `import` 就是 `../agent/agent.js`，所以模块求值**早于该子进程里的任何语句**
  （含 `serverProxy.connect`）—— 这是 agent 子进程最早能挂钩子的位置。
- **为什么不污染离线用例（关键）**：`tools/` 下十几个用例都 `import { Agent } from 'src/agent/agent.js'`。
  若在**测试进程**里也装兜底，一次未处理拒绝就会从"测试崩（红）"变成"打行日志继续（绿）" ⇒ **门禁被这道网悄悄糊住**。
  所以加了一条**正向信号**判据：入口脚本名是 `init_agent.js`（`process/agent_process.js:141` 起子进程就是这么起的）。
  需要强制开关时：`AGENT_CRASH_GUARDS=1`（强制装）/ `AGENT_CRASH_GUARDS=0`（强制不装）。
- **残留下界（已交接）**：`process/init_agent.js`（本单写域外）若想更早挂勾子，可在该文件
  `installLogPrefix();`（现第 12 行）之后加一行 `installAgentCrashGuards();`（从 `../agent/agent.js` 具名引入）。
  不加也**不构成缺口**：模块求值已经早于该文件的一切语句。此项只是"让钩子位置在代码上更显式"。

### 2.5 为什么"`lint_hard` 绿"不等于"没有裸 async 调用"

`verify.md` §6.3 已指出：`no-floating-promise = 0` 这个指标由 `eslint-plugin-no-floating-promise` 产出，
**只能识别本文件内可静态解析的 async 函数**；`this.handleMessage(...)` / `this.actions.resumeAction()`
这类**成员调用**不在其判定范围 ⇒ 7 处裸调用与"指标 0"并不矛盾。
本单因此把断言做成"**分类判定**"而不是傻 grep：每个调用点归为
`awaited / caught / guarded / definition / comment / bare`，`bare` 必须为 0（含"被 `guardTurn`/`_safeTurn` 包裹"这一合法类）。
`lint_hard` 修后仍为 0（`no-undef = 0 · no-floating-promise = 0`，扫 190 个文件），但它**不再是**这条缺陷的证据。

---

## 3. CORE-03 — `createAgent` 的同步占位锁

### 3.1 缺陷复核

`git show HEAD:mindcraft/src/mindcraft/mindcraft.js:63-110`：

- `:63` 的"同名进程还在跑"检查读的是 `agent_processes[name]`；
- 而这个值要到 `:110`（`spawn` **之后**）才写进去；
- 两者之间隔着 `await getServer(...)`（外加 `issueAgentToken` / `AgentProcess` 构造）；
- `AgentProcess.start()` 里那道闸（`agent_process.js:132-135`）救不了：它判的是**实例**自己的状态，
  两个不同实例各判各的。

⇒ 两条并发 `create-agent` 都能穿过检查，各 spawn 一个进程 = **两个同名 bot + 一个控制面管不到的孤儿**。

### 3.2 改动

| 位置（改后） | 改动 |
|---|---|
| `mindcraft.js:34` | 新增 `const pending_creates = new Set();` —— **与 `agent_processes` 分开的占位表** |
| `mindcraft.js:83-94` | 取 `requested_name` 后**第一件事**判"同名创建进行中"⇒ 早返回（可读话术，不能等到 spawn 才发现） |
| `mindcraft.js:108` | **同步占坑** `pending_creates.add(requested_name)` —— 在**任何 await 之前**（`Set.add` 是同步的，与 await 无关） |
| `mindcraft.js:111-170` | 整个创建过程包进 `try { ... } finally { pending_creates.delete(requested_name); }`；**释放用占坑时那个键**（`requested_name`），因为 `JSON.parse(JSON.stringify(settings))` 抛错时 `agent_name` 甚至还没赋值 |
| `mindcraft.js:314` | `__test.pending()` 只读快照（离线用例断言"占完坑就放"） |

### 3.3 为什么占位表必须与进程表**分开**

`agent_processes` 的语义是"**已存在的进程**"，它有别的使用者与约束：

- `destroyAgent()` 要在**确认退出之后**才删它、`getAgentProcess()` 要把它交给控制面；
- 若拿它当锁：
  - 创建失败/抛错时会留下"一行半成品" ⇒ 面板认为这个 bot 存在，实际没有进程；
  - 占位期间 `destroyAgent` 会把它当成真进程去 `stopAndWait({graceMs:5000, killGraceMs:3000})` ⇒ 白卡 8 秒。

占位表只在本文件里活着，不进任何出口（除 `__test` 的只读快照）。

### 3.4 失败路径的三条路都要释放

`finally` 覆盖：成功、内层 `catch`（`destroyAgent` 兜底后 return）、以及 `JSON` 深拷贝**同步抛错**。
漏一次释放 = 这个名字**永久**建不出来（每次都被自己的占位拦住），而日志里只有一句"正在创建中"，排查成本极高 ⇒
离线用例专门断言了"同步抛错后占位已释放"。

---

## 4. 验证

### 4.1 静态

| 命令 | 结果 |
|---|---|
| `node --check src/agent/agent.js` 等 4 个文件 | **4/4 OK** |
| `npx eslint src/agent/agent.js src/agent/conversation.js src/agent/commands/index.js src/mindcraft/mindcraft.js`（在 `mindcraft/` 下） | **exit 0，无输出** |
| `node tools/lint_hard.mjs` | **PASS**：`no-undef = 0 · no-floating-promise = 0`（扫 190 个文件） |
| `node tools/preflight.mjs` | **PASS**（含前缀 import 规矩 422 条、API 扫描、函数体冒烟；依赖注入审计 A 档 0 处） |

### 4.2 本单新增的两个离线用例（放 `tmp/`，按要求保留）

```bash
cd /e/我的世界ai
node tmp/r11_core01_conversation_unit.mjs        # 16/16 PASS
node tmp/r11_core02_03_guards_unit.mjs           # 29/29 PASS
```

**`tmp/r11_core01_conversation_unit.mjs`（CORE-01，16 条断言）** —— 构造「两个会话 + 无活跃会话」：

- **负控（反证 fixture 真的打到缺陷点）**：把**旧实现原样复刻**（逐字取自 `git show HEAD` 的 254-259 行），
  在同一 fixture 上断言**确实抛 `TypeError`（含 "null"）** ⇒ 证明"修后不抛"不是 fixture 没打到点；
- 场景 1：`endAllConversations()` 不抛、`ended === 2`、`failed` 为空、两个会话的排队消息都真的进了 `history`；
- 场景 2：先有活跃会话 → 结束它（`activeConversation` 变 null）→ 再结束第二个会话**不抛**（旧代码在这一步炸）；
- 场景 3：不存在的会话返回 `false`；
- 场景 4：`history.add` 抛错时 `endAllConversations` 仍不抛、两个会话仍都走完（各自独立兜错）；
- 场景 5：`commandFailureLine` 单行、点名命令与原因、`undefined` 也有可读结果、多行+超长被压平且有长度上限。

**`tmp/r11_core02_03_guards_unit.mjs`（CORE-02/03，29 条断言）**：

- 正控：裸 `Promise.reject` **会计到** `unhandledRejection`（证明计数器有效）；
- `guardTurn` 返回原 Promise、包住的 rejection **不再** unhandled、同步抛错也接住并返回 null、同步返回值原样透传；
- `installAgentCrashGuards`：装得上、**幂等**、记下**栈**（`/漏网的拒绝[\s\S]*at /`）、非 Error 原因不炸、默认**不** `process.exit`、严格模式 `exitOnUncaught=true` 时 `exit(1)`；
- 静态**分类**断言：`agent.js` 无裸 `handleMessage/respondFunc/resumeAction`（`bare = 0`）、`conversation.js` 无裸 `handleMessage`；
  ①~③ 被 `guardTurn` 包住 ≥3 处、④~⑥ 被 `_safeTurn` 包住 ≥3 处；
- 兜底**位置**断言：模块求值期安装（不是只在构造函数里）、判据是入口脚本名 `init_agent.js`、两个钩子都在；
- **记录项**：`mindserver_proxy.js` 的第 ⑦ 处仍为裸 `respondFunc`（交 control-plane）；
- CORE-03：占位表与进程表**分开**、`pending_creates.add` 在**第一个 await 之前**、释放在 `finally`、释放键是 `requested_name`；
- CORE-03 动态：让 `JSON.stringify` 同步抛（塞一个 `BigInt`）⇒ `createAgent` reject（**不吞错**）、**占位已释放**、不进进程表。

> CORE-03 的"两条并发 `createAgent`"**没有**做动态用例：真跑会**起一个真的 bot 子进程**（要连服务器、会写生产存档），
> 本轮明令禁止。改为：静态断言"add 在第一个 await 之前" + `finally` 存在 + 失败路径动态验证释放。
> 这条"没做的验证"请复核时按此口径看待，不要当成"已验证并发不双开"。

### 4.3 全仓回归

| 命令 | 结果 |
|---|---|
| `node tools/unit_all.mjs` | **164/165 通过，5 跳过**；唯一失败 `web_dist_manifest_unit`（见下，**与本单无关**） |
| 定点重跑 6 个相关单测 | `agent_cancel_late_reply_unit` / `agent_failed_reply_unit` / `bot001_identity_unit` / `module_cycle_unit` / `control_plane_guard_unit` / `ai205_used_command_unit` —— **全 PASS** |

**`web_dist_manifest_unit` 失败说明（不是本单造成）**：

```
FAIL 产物绑定的源码指纹与当前 web/src 一致（防"改了源码没重建"）
     清单=sha256:e6ed4489d421… 当前=sha256:feb3aa22c606…（46 个输入）
```

该断言比的是 `web/src/**` 的指纹与 `mindcraft/web-dist/MANIFEST.json`。本单**没有改 `web/` 任何一个字节**
（写域只有 `mindcraft/src/agent/*` + `mindcraft/src/mindcraft/mindcraft.js`），
是**并行进行的 `web-app` 任务（t4/t8，改 `web/src`）改了源码但还没重建产物**。重建方式是它自己脚本里给的提示：
`cd web && npm ci && npm run build && node ../mindcraft/tools/sync_web_dist.mjs`。**不在本单写域，未执行。**

---

## 5. 变更文件清单（写域内，未越界）

| 文件 | 改动要点 |
|---|---|
| `mindcraft/src/agent/agent.js` | `installAgentCrashGuards` + 模块求值期安装（含"只在本子进程里装"判据）；`Agent#guardTurn`；①②③+公频 4 处裸调用改为 `guardTurn` |
| `mindcraft/src/agent/conversation.js` | `_safeTurn`；④⑤⑥+`history.add` 4 处裸调用改为 `_safeTurn`；`endConversation` 判空守卫 + 返回值；`endAllConversations` 逐会话独立兜错 |
| `mindcraft/src/agent/commands/index.js` | `try/finally` → `try/catch/finally`（内部错误变一行结果）；新增并导出 `commandFailureLine` |
| `mindcraft/src/mindcraft/mindcraft.js` | `pending_creates` 同步占位锁（进入即占坑、`finally` 释放、与 `agent_processes` 分开）；`__test.pending()` |

**新增（非源码）**：`tmp/r11_core01_conversation_unit.mjs`、`tmp/r11_core02_03_guards_unit.mjs`、本文件。

---

## 6. 残留与交接（明确写清，避免"看起来修完了"）

1. **第 ⑦ 处未修**（`mindserver_proxy.js:159-165`，原 138-144）—— 属 `control-plane` 写域，
   修法已给（§2.3），用例里留了"仍裸着"的记录性断言。
2. **`process/init_agent.js` 的一行可选的显式化**（§2.4 末）：不加也没有缺口（模块求值已更早）。
3. **CORE-02 的"逐点 catch"只覆盖了报告列的 7 处 + 本单顺带 2 处**（公频 `respondFunc`、`history.add`）。
   `tools/` 的 CI 断言已按"分类判定"落地（§2.5），**以后新增成员调用**仍可能绕过 `no-floating-promise` 门禁 ⇒
   建议把 `tmp/r11_core02_03_guards_unit.mjs` 的 `auditCalls/classify` 挪进 `tools/`（下一轮）。
4. **CORE-03 的并发双开只在静态层面证明**（§4.2 末），未做真进程竞态用例 —— 需要一次"允许起 bot 子进程"的窗口。
5. **CORE-01/02/03 之外的同类项不在本单**：CORE-08（`handleMessage` 回合闸/并发重入）在 t7 里，
   本单**没有**加 `_turnBusy` 锁（避免同一文件两个写域互相覆盖）；本单只保证"不再抛、不再打死进程"。
6. `web_dist_manifest_unit` 当前红（并行 `web-app` 改 `web/src` 未重建产物），与本单无关，交给 t4/t8 收口。

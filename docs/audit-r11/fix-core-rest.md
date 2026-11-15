# R11 修复记录 · 运行时其余项（CORE-04/07/08/09/11/12/13/14/15/17 + PERF-07/08/14 + SEC-09）

- **任务**：`t7 — 运行时其余`（依据 `docs/audit-r11/00-全局扫描报告.md` §3.1 P1-B、§3.2 P2-1/P2-2/P2-3）
- **依赖**：`t3`（CORE-01/02/03，同批文件；本单在 t3 之后的代码状态上继续改，未回退 t3 的任何改动）
- **写域（声明的 4 类）**：`mindcraft/main.js`、`mindcraft/src/models/prompter.js`、`mindcraft/src/mindcraft/mcserver.js`、`mindcraft/src/agent/`（agent.js / conversation.js / history.js / speak.js / tasks/*、heartbeat_loop.js）
- **未做**：`git commit` / `git push`；未跑任何 `-Apply` / 写生产存档的脚本；未起真实 bot / 未连真实服务器。离线脚本的 `botsRoot` 全部指向 `tmp/`。
- **产出**：本文件 + `tmp/r11_core_rest_unit.mjs`（62 条断言）+ `tmp/r11_perf08_bench.mjs`（量化对比）

> **⚠ 两处"写域外"的改动必须让复核知道**（详见 §10）：
> ① `src/utils/env_flags.js`（新增 `toInt`/`toBool`/`parseJsonEnv`）—— 报告 §4 修法**原文**就要求复用这个文件的实现，且它是纯增量（3 个纯函数），不属任何其它队员写域；
> ② `tools/` 下 3 个夹具的一行式口径校准 —— 都是**修复本身必然改变的被断言字符串/字节口径**，不改则门禁必红。两处都逐条列在 §10。

---

## 1. 逐条总览

| ID | 一句话 | 落点（改后行号） | 验证 |
|---|---|---|---|
| CORE-04 | env 覆盖不转类型：`MAX_MESSAGES` 静默失效、`LOG_ALL=false` 反而开启 | `utils/env_flags.js:111/130/152`；`main.js:127/131/134` | 离线逐值断言 8 条 + grep 断言 |
| CORE-07 | 任务收场无幂等闩，每 300ms 重放 `/clear` | `tasks.js:295/447`、`agent.js:1566/1573` | 离线幂等断言 + 静态断言 |
| CORE-08 | `handleMessage` 并发重入无互斥 | `agent.js:832/866/881` | 离线并发/串行断言 |
| CORE-09 | `writeFileSync` 第三参被写成回调（死代码 + 丢真因） | `prompter.js:165-169` | 静态断言 |
| CORE-11 | 任务指示恒 `present:true`/`name:null`、`task_id` 从未赋值 | `tasks.js:282`（+ `prompter.js:788/802` 的读侧兜底） | 离线 + 静态断言 |
| CORE-12 | 无版本号时 `null.startsWith` 崩、MOTD 无守卫 | `mcserver.js:69/199/233`；`mindcraft.js`（消费端，§10） | 离线 5 条 + 静态 |
| CORE-13 | `wait_time_limit` 无限翻倍 | `conversation.js:112/158` | 静态 + 数值模拟 |
| CORE-14 | `routeResponse` 会话分支漏传 `internal` | `agent.js:1122` | 静态逐调用点断言 |
| CORE-15 | 启动期 `JSON.parse` 与逐 profile 创建无兜底 | `main.js:19/90-134/164-215` | 静态 5 条 |
| CORE-17 | `_handleDeath` 对 `bot.entity` 无守卫、坐标同引用 | `agent.js:670/679/693` | 离线 4 条（含快照复现） |
| PERF-07 | 心跳无退出条件，断线后 300ms 空转刷日志 | `heartbeat_loop.js:33-46/…`；`agent.js:1366` | 离线 6 条 |
| PERF-08 | 每条消息 2–4 次全量 stringify + 同步写 | `history.js:65/421/483-521/592`；`agent.js:73/1470/1500/1517` | **量化对比**（§4） |
| PERF-14 | `getHistory()` 每次 JSON 往返深拷贝 | `history.js:157` | 离线 3 条 |
| SEC-09 | TTS 临时文件名可预测 | `speak.js:199` | 静态 2 条 |

---

## 2. CORE-04：环境变量覆盖必须转类型

**缺陷**：`main.js` 一律裸赋值。`MAX_MESSAGES=50` 拿到字符串 `"50"` ⇒ `history.js` 的
`Number.isFinite("50")` 为 false ⇒ **静默回退 30**；`LOG_ALL=false` 是非空字符串 = truthy
⇒ **反而打开**全量 prompt 落盘（玩家聊天原文/记忆摘要/模型输出全进 `logs/`，本仓历史上
就因日志泄露出过事故）。

**改动**：
- `src/utils/env_flags.js` 新增三个**纯函数**（报告 §4 原文就指向这里复用同一套白名单）：
  - `toBool(raw, fallback)` — 只认 `1/true/yes/on` 为真、`0/false/no/off` 为假，未知值保持 fallback（**不猜**）；
  - `toInt(raw, fallback, min, max)` — 拒绝 NaN/小数/空串，并夹在 `[min,max]`；
  - `parseJsonEnv(raw, fallback, varName)` — 坏 JSON **只告警不抛**（顺带给 CORE-15 用）。
- `main.js`：`MINECRAFT_PORT`/`MINDSERVER_PORT` 走 `toInt(...,1,65535)`；
  `MAX_MESSAGES` 走 `toInt(...,1,1000)`；`NUM_EXAMPLES` 走 `toInt(...,0,50)`；
  `LOG_ALL` 走 `toBool`；`PROFILES`（原来被 `JSON.parse` 了**两次**）/`BLOCKED_ACTIONS` 走 `parseJsonEnv` + 数组形状校验。

**为什么抽出纯函数**：`main.js` 是入口、import 即执行、**没法单测**（与 `parseInsecureCoding`
抽出去的理由完全一样）。现在 `tmp/r11_core_rest_unit.mjs` 能逐值断言。

---

## 3. CORE-07 / CORE-08：收场幂等 + 回合互斥

### 3.1 CORE-07（收场幂等闩 + 副作用搬出高频判定）

原来 `isDone()` 是**纯判定**函数，却在成功分支里广播 `/clear`，而它被
`checkTaskDone()` 在**心跳里每 300ms** 调一次 ⇒ 判定成功后到进程退出之间每 300ms
一轮 `/clear` 刷屏 + 命令风暴，外加每拍的 `history.add+save` 与 `applyTaskEnd` 重放。

改动：
- `tasks.js`：新增 `applyEndSideEffects()`（一次性 `/clear` 广播，自带 `_endSideEffectsDone` 闩）；
  **从 `isDone()` 里把副作用整个删掉**（现在那里只剩判定）。
- `agent.js` `checkTaskDone()`：`if (this._taskEndApplied) return;` 幂等闩；
  首次判定时先 `this.task.applyEndSideEffects?.()`（在可能 `killAll/cleanKill` 之前），再落库/收场。

> 报告还建议"校验器节流到 500ms/1s"。**本单没有做**：幂等闩已经消除了"收场后每 300ms 重放"
> 这个真实问题，而"任务进行中的 `validator.validate()` 频率"是**检测延迟 vs CPU** 的取舍：
> 节流到 1s 会让"任务成功"最多晚 1s 被识别，且现有多个用例按"连续调 `isDone()` 观察状态变化"
> 写，节流会改语义。留作下轮（`isDone({cheap:true})` 的显式口径）。见 §11 残留。

### 3.2 CORE-08（回合闸）

`handleMessage` 是"一整轮对话/命令处理"，原来**没有任何互斥**：会话监视器每拍"催一句"、
玩家聊天、死亡/初始化/自提示可以**同时**进来 ⇒ history 交错；更糟的是**命令执行路径没有**
模型层那种"被新消息取代"的丢弃逻辑 ⇒ 同一条 `!collectBlocks` / `!newAction` 可能并发执行两次。

改动（最小侵入、**业务本体一行未改**）：
- 原 `handleMessage` 的**方法体原样**改名为 `_handleMessageTurn()`（业务逻辑零改动）；
- 新 `handleMessage()` 只做准入（`agent.js:832`）：
  - **内部回合**（`opts.internal === true`）碰上忙 ⇒ **直接丢弃这一拍**（返回 `false` + 一行日志）。
    这些本来就是周期性提醒，下一拍还会来，丢一拍不损失玩家消息；
  - **外部来源**（玩家/别的 bot）碰上忙 ⇒ **排队**（`_turnChain` 串行链），**一条都不丢**；
- `_runTurnExclusive()` 维护 `_turnBusy`（`finally` 复位）。

**为什么不是简单 `if (busy) return`**：那会丢玩家消息；而"全部排队"又会把内部催prompt
堆在队尾（会话监视器每秒一次，越堆越多）。两者分开处理才同时满足"不并发"和"不丢消息"。

**死锁自查**：`self_prompter.start()` 调 `startLoop()` 时**没有 await**
（`self_prompter.js:43`、`:160`），所以"`!goal` 命令在回合内启动自提示循环"不会
出现"回合等自己排的队"的死锁；心跳里 `modes.js`/`self_prompter.js` 的 `handleMessage`
调用也都排在回合之外。

---

## 4. PERF-08：memory.json 落盘（含量化前后对比）

**缺陷**：每条消息 ≈ 2–4 次 20KB 级全量 `JSON.stringify`（`capSize` 内部多次量字节）
\+ 1 次**同步** `writeFileSync` + 1 次 `rename`；而 `add()` 的频率是"每条聊天 + 每条命令迭代"。

改动三处（互相配合，缺一不可）：
1. **落盘复用**（`history.js:421`）：`capSize` 的收尾验证本来就序列化过一遍 `out`，
   现在把它记到 `_lastCappedJson`（`history.js:483/521/592`），`save()` **直接复用** ⇒ 常见路径**只序列化 1 次**；
2. **去缩进**：落盘与字节预算统一成**紧凑 JSON**（`MEMORY_FILE_LIMIT_BYTES` 提到模块顶层，`history.js:65`），
   CPU 与产物体积同时下降（"20KB 上限"从此指**真正写进文件**的字节，不再是缩进后的字节）；
3. **合并窗口**（`agent.js:73/1470`）：`saveMemoryQuietly()` 加 500ms 去抖，窗口内多次调用只落盘最后一次
   （语义仍是 fire-and-forget：不 await、失败只记日志、绝不抛）；**`cleanKill()` 走
   `flushMemoryNow()`（`agent.js:1517`）同步立即写** —— 否则 `process.exit()` 之后
   合并窗口里的最后一条记忆（含 cleanKill 刚 add 的 system 消息）会**丢**。

### 4.1 量化对比（`node tmp/r11_perf08_bench.mjs`，实测输出）

场景：20 条消息（每条 ~215 字符），消息到达间隔 40ms（= 25 msg/s，比真实聊天更密集）。

| 指标 | A 改前（每条消息一次：缩进×2 + 同步写） | B 改后（合并窗口 + 紧凑复用） | 变化 |
|---|---:|---:|---|
| `save()` 次数 | 20 | **2** | **−90%** |
| 全量 `JSON.stringify` | 40 次（40 次带缩进） | **2 次**（0 次带缩进） | **−95%** |
| 序列化总字节 | 120 490 | **7 837** | **−93%** |
| 落盘文件字节 | 5 562 | 5 011 | −10% |
| 纯 CPU/IO（20 次落盘，不含 sleep） | 5.77 ms | 单次 0.37 ms × 2 次 = **0.75 ms** | **−87%** |
| 20 条消息墙钟总耗时 | 970 ms | 1045 ms | 基本不变（**被 20×40ms 的模拟间隔主导**，不是 CPU） |

口径说明（脚本里也写明）：
- A 侧不是估算：改前的 `save()` 就是 `writeFileSync(tmp, JSON.stringify(this.capSize(data), null, 2))`，
  而 `capSize()` 第一句 `if (byteLen(out) <= LIMIT) return out`（`byteLen` 用 `null, 2`）
  ⇒ 预算内数据恰好是"2 次缩进全量序列化"，脚本按此复刻。
- **单次**落盘成本两边同一量级（改后 0.37ms vs 改前 0.29ms：改后 `capSize` 还做字段裁剪/拷贝，
  而 A 侧模拟未计这部分；亚毫秒数字受 JIT/噪声影响，不单独当结论）。有意义的数字是
  **同一批 20 条消息的同步落盘总占用**：5.77ms → 0.75ms。
- 脚本自带 5 条断言（序列化次数不多于改前、总字节显著更小、落盘次数更少、无缩进序列化、文件更小），跑一次即校验口径没退回。

---

## 5. PERF-07：心跳循环的退出条件 + 日志限流

**缺陷**：`runHeartbeatLoop` 支持 `shouldStop`/`maxIterations`，但**生产两个都不传**
⇒ 循环只能由进程退出终止。一旦 bot 不可用（断线 / 已 `quit` 但进程还在），
`update()` 每拍抛错、被 catch 吞掉后继续 ⇒ 每 300ms 空转 + **3.3 行/秒 ≈ 1.2 万行/小时**，
把面板 `bot-output` 环形缓冲也冲掉（真线索反而看不见）。

改动：
- `heartbeat_loop.js`：新增 `maxConsecutiveFailures`（默认 0 = 不停，保持既有用例语义）与
  `warnRepeatMs`（默认 0 = 不去重）；连续失败达阈值 ⇒ **主动 break**（停循环不杀进程，收场仍由 `cleanKill`/断线处理负责）；
  同一错误消息按 N 毫秒限流，并打印"已连续 N 拍"。
- `agent.js:1366`：生产接线 —— `shouldStop: () => this._shuttingDown === true`、
  `maxConsecutiveFailures: 30`（≈9s）、`warnRepeatMs: 10_000`；
  `cleanKill()` 首行置 `_shuttingDown = true`（`agent.js:292` 初始化）。

**为什么不用 `!bot.entity` 当停止条件**（报告建议里有这一条）：**死亡→重生**期间
mineflayer 会短暂清空 `entity`，用它当判据会把心跳**永久停掉**（bot 从此再也不动，比空转严重得多）。
所以停止判据只取"真的进终态"（`_shuttingDown`）+ "连续失败 30 拍"，后者覆盖"进程还在但 bot 已废、没人调 cleanKill"。

---

## 6. CORE-17 / CORE-14 / CORE-11 / CORE-09

- **CORE-17**（`agent.js:670-693`）：入口守卫 `const ent = this.bot?.entity; if (!ent?.position) return;`
  （**跳过时不置 `_deathHandledAt`**，让下一次触发还能正常处理）+ 坐标**立刻快照**成纯数字；
  `landmarks.rememberSite` 传快照而不再是 `bot.entity.position` 的引用；
  距离改用**两份独立数字快照**的 `Math.hypot`（原来 `distanceTo(death_pos)` 在"同一个 Vec3 原地更新"时恒 0，
  于是永远建议"就在 0 格内，直接去捡"）。
- **CORE-14**（`agent.js:1122`）：会话分支补 `{ internal: is_internal }` —— 同一函数里其它三处早就传了，
  只有这处漏，导致内部回合的回复被 `openChat` **广播**而不是回给上一位说话者。
- **CORE-11**（`tasks.js:282`）：`this.task_id = task_data?.task_id ?? null;` 一处补上，三处受益
  （`resetHellsKitchenProgress` 不再是死代码、面板 `name` 不再恒 `null`、prompt 日志能按任务对账）；
  读侧（`prompter.js:788/802`）同时加 `?.` 兜底（早期启动/离线用例里 `agent.task` 可能还不存在）。
- **CORE-09**（`prompter.js:165-169`）：`writeFileSync(fp, json, (err) => …)` → 同步 `try/catch` + 点名文件的 warn。
  原来那个回调**永不执行**（函数被当 options），真失败（EACCES/ENOSPC）反而把整只 bot 弄起不来且日志丢真因。

---

## 7. CORE-12：getServer 版本判定与 MOTD

- `mcserver.js:69` 新增 `motdTextOf()`：认 `{text}`、**纯字符串**（协议允许）、`{text, extra[]}`、缺失/其它，
  **任何形状都不抛**（它跑在 `mc.ping` 的**回调**里，抛出去没人接 ⇒ 那个 promise 永远 pending）。
- `mcserver.js:199`：`const sv = String(serverVersion ?? '').trim();` + 空则抛
  `serverError('VERSION_UNKNOWN', …)` —— 不再 `null.startsWith` 崩；`charAt` 判据保留。
- `mcserver.js:233`：`serverError(code, message)` 让错误带 machine-readable `code`
  （`SERVER_NOT_FOUND` / `VERSION_UNKNOWN` / `VERSION_UNSUPPORTED` / `VERSION_MISMATCH`）。
- **消费端**（`mindcraft.js` 的 `getServer` catch，见 §10）：`explicitVersion` 判据 ——
  用户显式写了版本 ⇒ 探测失败只降级成警告继续连；`auto` 且探测失败 ⇒ **拒绝创建**
  （`VERSION_PROBE_REQUIRED`），不再"一律继续连"把版本判定失败伪装成连接警告。

---

## 8. CORE-13 / CORE-15 / PERF-14 / SEC-09

- **CORE-13**（`conversation.js:112/158`）：`Math.min(this.wait_time_limit * 2, MAX_WAIT_TIME_LIMIT)`，上限 5 分钟。
  原来 30s→60→120→…→∞，几小时后阈值到小时级 ⇒ "她该回一句了"**事实上永不发生**，会话静默挂着。
  > 报告建议的"文案里加：要么回一句、要么结束会话"**未采纳**：`bot001_identity_unit` 用
  > `/hasn't responded in[\s\S]{0,120}\{ internal: true \}\)/` 的**固定窗口**断言该调用点显式传 `internal`，
  > 加长文案会把它挤出窗口。CORE-13 的修复本体（封顶）与该文案无关，保持原文案不动。
- **CORE-15**（`main.js:19/90-134/164-215`）：
  - `readJsonFile(fp, what)`：ENOENT/坏 JSON 一律转**人话**（点名文件与原因）；
  - `task_id` 不存在 ⇒ 显式 `task_id "X" 不存在于 <path>；可选值：…`（原来 `settings.task = undefined` 后赋值 ⇒ `TypeError`）；
  - profile 循环改成**两段**：先把所有 profile **读+解析**完（这一步失败不留任何进程），坏的记进 `rejected` 汇总；
    再逐个 `await createAgent`（能拿到成功/失败），单个失败只记一次、**继续其它 bot**；
  - 一个都没建起来 ⇒ `await shutdownAndWait({exitAfter:false})` 再 `exit(1)`（不留半套）；
  - 顶层 `startAll().catch(...)`：把未预料异常变成"人话 + 非 0 退出码"。
- **PERF-14**（`history.js:157`）：`this.turns.map(t => ({...t}))` 浅拷贝（仍是新对象，调用方误改不污染内部）。
  唯一的消费者 `stringifyTurns` 只读不改；需要深隔离时再上 `structuredClone`。
- **SEC-09**（`speak.js:199`）：`tts_${randomUUID()}.mp3` + `fs.writeFile(..., {flag:'wx'})`
  （已存在即失败）。原来 `Date.now()` 毫秒精度，同毫秒两条语音算出**同一路径** ⇒ 后写覆盖先写。

---

## 9. 验证

### 9.1 静态

| 命令 | 结果 |
|---|---|
| `node --check` × 11 个改过的源文件 | **全部通过** |
| `npx eslint src main.js`（仓内正式 lint 口径） | **exit 0** |
| `npx eslint` 本轮改过的 11 个 src 文件 + 3 个 tools 夹具 | **exit 0**（仅 `tools/bot007_010_history_unit.mjs:117` 有**改前就存在**的 `require-await`，见 §10.2） |
| `node tools/lint_hard.mjs` | **PASS**：`no-undef = 0 · no-floating-promise = 0`（扫 190 文件） |
| `node tools/lint_ratchet.mjs` | **PASS**：`tools/ 272 ≤ 272`、`src/ 0 ≤ 0` |
| `node tools/preflight.mjs` | **PASS**（前缀 import 规矩 422 条 0 违规、API 扫描、冒烟） |

### 9.2 离线用例（新增，放 `tmp/`）

```bash
cd /e/我的世界ai
node tmp/r11_core_rest_unit.mjs     # 62/62 PASS
node tmp/r11_perf08_bench.mjs      # 量化对比 + 5 条口径断言 PASS
```

`r11_core_rest_unit.mjs` 覆盖：CORE-04 逐值（含 `LOG_ALL=false` 真的关闭、`toInt` 夹紧）、
CORE-15 五条、CORE-09 静态、CORE-11 `task_id`、CORE-07 幂等（`/clear` 只发一轮）、
CORE-08（内部丢弃 / 玩家排队 / **两个回合最大并发 = 1**）、CORE-13（含连推 20 次数值模拟）、
CORE-14（逐调用点断言）、CORE-12（MOTD 四形状 + `serverError.code` + 消费端区分）、
CORE-17（无 entity 不抛 + `_deathHandledAt` 未误置 + **坐标快照**）、
PERF-07（阈值停 + 限流 + `shouldStop`）、PERF-14（浅拷贝隔离）、PERF-08 静态、SEC-09 静态。

> 用例里所有"读源码断言"都先**剥注释**再断言 —— 这些修复的注释里就抄了"缺陷原貌"的旧代码
> （`writeFileSync(..., (err) => ...)`、`JSON.stringify(..., null, 2)`、`serverVersion.startsWith(...)`），
> 不剥会把说明文字当成"没修"。

### 9.3 全仓回归

`node tools/unit_all.mjs` → **162/165 通过，5 跳过**。3 个失败**全部不是我改的文件**：

| 失败用例 | 断言的源码 | 失败原因 |
|---|---|---|
| `control_plane_guard_unit` E1/E1b/E2/E2b | `src/mindcraft/mindserver.js` | control-plane 把 handler 包进了 `idempotentHandler(socket, 'start-agent', async …)`，夹具用 `block("socket.on('start-agent'", 1200)` 的**固定 1200/2000 字符窗口**再也够不到 `takeToken(...)` / `await mindcraft.startAgent(` / `await mindcraft.destroyAgent(` |
| `control_plane_r6_unit` C4 ×3 | 同上 | 同上（窗口没覆盖到 `knownAgent(...)` 收口） |
| `people_recovery_unit` R12b | 同上 | 同上（`mindserver.js` 的 people 相关字段形状被重排） |

`mindserver.js` 当前 diff 为 **3686 insertions / 3436 deletions**（t6 的 PERF-01/05 + CORE-05/06/10 在进行中），
本轮我**一个字节都没动它**。这三个夹具需要由 **t6 的 owner 在 refactor 收口时按新结构重算窗口**（它们本来就有"固定字符窗口会假失败"的注释）。§11 也列为交接项。

定点重跑（我改到的模块相关）：`agent_heartbeat_unit`、`bot007_010_history_unit`、`runtime_survival_unit`、
`agent_failed_reply_unit`、`bot001_identity_unit`、`ai205_used_command_unit`、`module_cycle_unit`、
`history_memory_atomic_unit`、`history_corrupt_memory_unit`、`r6_task_end_unit`、`task_pickup_unit`、
`sec002_env_flags_unit` —— **全 PASS**。

---

## 10. 写域外的两处改动（必须复核）

### 10.1 `src/utils/env_flags.js`（新增 3 个纯函数，纯增量）

- **为什么**：CORE-04 需要"白名单布尔 + 夹紧整数 + 容错 JSON"三种解析，且必须**可单测**
  （`main.js` import 即执行，测不了）。报告 §4 的修法原文是
  「布尔解析**直接复用** `utils/env_flags.js` 里已修好的白名单实现 —— 同一个坑已经踩过一次并修好，这里又留了一份」。
- **影响面**：只在文件末尾**追加** `toBool`/`toInt`/`parseJsonEnv`（+ 一段说明），
  **没有改动** `parseInsecureCoding` / `insecureCodingBanner` / 现有常量与导出；`sec002_env_flags_unit` 仍 PASS。
- **并行风险**：本批 79 条里没有其它条目以 `env_flags.js` 为写域。
- 若复核认为必须严格守住"只改 4 类文件"，可把这三个函数搬到 `main.js` 顶部（同一逻辑），
  代价是失去离线用例覆盖 —— **不推荐**。

### 10.2 `tools/` 下 3 个夹具的口径校准（都是一行/一处的"被断言字符串本身变了"）

| 文件 | 改动 | 为什么必须改 |
|---|---|---|
| `tools/agent_failed_reply_unit.mjs` | 断言 needle `'this.routeResponse(source, res);'` → `'this.routeResponse(source, res'` | **CORE-14 就是要改这一行**（补 `{ internal: is_internal }`）。用例要证的是"guard 排在落库/回声**之前**"，与 opts 无关 |
| `tools/bot007_010_history_unit.mjs` | `bytesOf` 从 `JSON.stringify(obj, null, 2)` → `JSON.stringify(obj)` | **PERF-08 去掉了输出缩进**，"20KB 上限"从此指真正写进文件的字节；不校准会把"文件 19.9KB、缩进后 20.5KB"误判成失败（实测 20513） |
| `tools/runtime_survival_unit.mjs` | 落盘入口计数 `this.saveMemoryQuietly()` ≥3 → `this.(saveMemoryQuietly|flushMemoryNow)()` ≥3 | **PERF-08 要求 `cleanKill` 走同步立即写**，于是清场路径从 `saveMemoryQuietly()` 换成 `flushMemoryNow()`；用例真正的不变量（"不许裸调 `this.history.save()`"）仍单独断言且 PASS |

三个文件都只改**断言口径**，没有放宽任何安全/正确性判据；改后逐个 PASS。
（`tools/bot007_010_history_unit.mjs:117` 的 `require-await` 是**改前就存在**的，`npm run lint` 不覆盖 `tools/`，
`lint_ratchet` 基线也未变。）

---

## 11. 残留与交接

1. **`mindserver_proxy.js` 的面板"任务指示"**（CORE-11 的另一半）：`present: agent.task ? {present:true,…}` 仍恒为 `true`。
   该文件属 **control-plane** 写域，本单未动。建议改法（一行）：
   ```js
   task: agent.task ? {
       present: !!agent.task.data,                 // ← 真实判据：有没有任务数据，而不是有没有 Task 对象
       name: agent.task.task_id ?? null,           // ← 已由 tasks.js:282 保证有值
       type: agent.task.task_type ?? null,
       startedAt: agent.task.taskStartTime ?? null,
   } : { present: false },
   ```
   `name` 那一半**已经被本单修好**（`task_id` 现在真的有值）。
2. **CORE-12 的消费端改动落在 `mindcraft.js`**（`getServer` 的 catch 区分两种失败）——
   该文件不在 t7 声明的写域里，但 CORE-12 的修复**不可能只靠 `mcserver.js` 完成**
   （消费端原来无条件"继续连"）。`mindcraft.js` 是 t3 分配给我的文件、本批无其它队员以它为写域，
   故一并改，并在此显式声明。
3. **CORE-07 的"校验器节流"未做**（见 §3.1 末），建议下轮用 `isDone({ cheap: true })` 的显式口径。
4. **3 个 `tools/` 夹具的窗口重算**：`control_plane_guard_unit` / `control_plane_r6_unit` / `people_recovery_unit`
   当前红，全部因为 `mindserver.js` 被 t6 重构（`idempotentHandler(...)` 包装）后**固定字符窗口**够不到被断言调用。
   需要 t6 收口时按新结构重算窗口（或把窗口改成"到下一个 `socket.on(` 为止"）。
5. **PERF-08 的进一步优化**：`capSize` 内部为了精确量 20KB 仍会做多次序列化（改前改后次数相同）。
   `_lastCappedJson` 已经消掉了"落盘那一次"，但若要再降，需要"按字段增量估算字节"的预算器
   （精度换 CPU），本轮未做 —— 现在的组合（合并窗口 + 复用 + 紧凑）已把 20 条消息的
   全量序列化从 40 次降到 2 次。
6. **真机验证未做**（本轮禁止起真 bot）：CORE-08 的"动作标签不闪"、PERF-07 的"断线后每分钟行数"、
   CORE-12 的 velocity 代理实测，都只有离线/静态证据。

---

# t13 复核返工（R1 + R7 顺带项 + R2 台账）

> 来源：`t13` verifier 复核 **R1**（我们自己 CORE-07 首修引入的新缺陷）、**R7 范围外项**
> （第 8 处裸 async 调用），以及 captain 对 **R2**（CORE-08 内部回合丢弃）的裁决。
> 本小节是**追加**，不改上文任何结论；上文 §3.1 描述的 CORE-07 首修形态已被本节取代。

## R1（返工）：`_taskEndApplied` 置位过早 ⇒ 「判死未收场」

### R1.1 缺陷复核（captain 已核实）

上一版 `checkTaskDone()`（`agent.js`）的执行顺序是：

```js
this._taskEndApplied = true;                        // ← 闩在这里
await this.history.add('system', `Task ended …`);   // ← 可能抛
await this.history.save();                          // ← 可能抛（磁盘满/权限/文件占用）
applyTaskEnd(this, res, {...});                     // ← 于是可能永远不执行
```

`history.save()` 抛错（本仓历史上真出过）时：闩已被消耗 ⇒ 之后每次心跳都 `return`
⇒ `applyTaskEnd` **永不执行** ⇒ 任务「判死但从未收场」（观测钩子、`killAll`/`cleanKill`
全部跳过），**而且日志里一个字都没有**。

> 这个缺陷是 `t7` 的 CORE-07 首修引入的 —— 首修解决了"每 300ms 重放收场"，
> 但把"至少收场一次"这条更基本的保证弄丢了。**两条都要成立**才算修对。

### R1.2 修法：两个状态位，一个布尔不行

`agent.js:1571-1655`（`checkTaskDone`），状态位在 `start()` 初始化（`agent.js:289-296`，三个字段实际在 `:293-296`）：

| 状态位 | 语义 | 何时置位 / 复位 |
|---|---|---|
| `_taskEndApplied` | **已收场**（完成闸） | 只在 `applyTaskEnd(...)` **正常返回之后**置 `true`；不再复位 |
| `_taskEndApplying` | **正在收场**（进入闸） | 进入收场流程时置 `true`；`finally` 里**无条件**复位 |
| `_taskEndApplyingLogged` | 进入闸被挡时的日志只打一次 | 每次开始收场时清 |

流程（`agent.js:1607-1655`；置完成闸 `:1645`，抛错 catch `:1646-1649`，复位 `:1653`）：

```
if (_taskEndApplied) return;                  // 已完成 ⇒ 一次任务只收场一次
if (_taskEndApplying) { 记一行日志; return; }  // 正在收场 ⇒ 重入让位（防双跑）
if (!task?.data) return;
res = task.isDone();  if (!res) return;
_taskEndApplying = true;
try {
    try { task.applyEndSideEffects?.() } catch → warn            // 副作用（Task 自带幂等闩）
    try { await history.add(...); await history.save() }         // ★ 记忆失败只 warn
    catch → warn '收场时写记忆失败（已兜住，收场照常进行）'       //   **不阻断收场**
    applyTaskEnd(this, res, {...});                              // ★ 唯一终止动作入口
    _taskEndApplied = true;                                      // ★ 成功返回后才置
} catch (e) {
    console.error('收场流程抛错（未标记"已收场"，下一次心跳会重试）: ' + 栈);   // ★ 必须吵
} finally {
    _taskEndApplying = false;                                    // ★ 允许重试，不允许变哑
}
```

逐条对应 captain 的五点要求：

1. **进入闸** `_taskEndApplying` 防并发重入双跑 —— ✅（`:1607`）
2. `_taskEndApplied` **只在 `applyTaskEnd` 成功返回后**置位 —— ✅（`:1645`）
3. `history.add/save` 失败**兜住但不阻断收场**（两件事分开） —— ✅（`:1631-1637`；置完成闸在 `:1645`）
4. 收场抛错时 `finally` 复位进入闸 ⇒ 下一次心跳**能重试**；抛错**必须吵** —— ✅（catch `:1646-1649`、finally `:1650-1654`）
5. 幂等仍成立：`applyEndSideEffects` 有 Task 自己的 `_endSideEffectsDone` 闩；
   `_taskEndApplied` 保证 killAll/终止动作不重放 —— ✅（用例 ④/⑤ 钉住）

**重试为什么不会重放 `killAll`**（回答"允许重试"与"不得重放"的表面矛盾）：
`applyTaskEnd` 内部的 `killAll()` / `cleanKill()` **各自被 try/catch 包住、失败只记日志不抛**
（`task_end_policy.js` 的"副作用边界刻意做窄"）。所以本方法 try 里能抛出来的错误
都发生在 `applyTaskEnd` **之前**（`isDone` / 副作用 / 记忆写）—— 那时终止动作还没被调用过。
⇒ 重试只可能补上"没做完的收场"，不可能重放终态动作。

### R1.3 用例（`tmp/r11_r1_taskend_unit.mjs`，31/31 PASS）

| 组 | 断言 |
|---|---|
| **⓪ 负控** | 把**上一版实现原样复刻**到用例里：`save()` 抛错后 `applyTaskEnd` **一次都没执行**、闩已被置成"已收场"、且**没有任何 warn** ⇒ 证明 fixture 真的复现了 t13 审出的缺陷（修后 ① 全过不是夹具没打到点） |
| ① | `save()` 抛错时 ① `checkTaskDone` 不外抛 ② **`killAll` 仍被调用 1 次** ③ `_taskEndApplied === true` ④ 进入闸复位 ⑤ 有 warn 且文案点名"收场照常进行" |
| ①b | `history.add()` 抛错时同样：`applyTaskEnd` 仍执行、仍标记完成 |
| ② | 并发/重入：第一次卡在 `await` 时第二、三次调用**立即返回**（不等待）、`killAll`/`save`/副作用**各恰好 1 次**、被挡时**恰好一行**日志、最终标记完成 |
| ③ | 收场抛错：**不**标记"已收场"、进入闸在 `finally` 复位、有 `ERR … 下一次心跳会重试`；**下一次调用会真的重试并成功** |
| ④ | 已收场后再调 2 次：`killAll` 仍是 1、副作用与落盘不重放 |
| ④b | 无 `task.data` / `isDone()` 返回 null：什么都不做（不置位不落盘） |
| ⑤ | 用**真 `Task`**（不是桩）验证 `applyEndSideEffects()` 幂等：第二次返回 `false`、`/clear` 不重放（2 个同伴 ⇒ 恰好 2 条） |

## R7 顺带项：第 8 处裸 async `handleMessage`（`modes.js:588`）

`fireModeAction()` 里的中断提示回合原来裸调 `agent.handleMessage(...)`。process 级兜底
（CORE-02）会网住 rejection、进程不会死，**但兜底没有上下文标签** —— 出问题时分不清是
「玩家聊天 / 死亡提示 / 模式中断提示」哪条路径抛的。

改法（与前 7 处同一范式，`modes.js`）：
- `try { const turn = agent.handleMessage(...); if (turn?.catch) void turn.catch(e => warn(...)) }`
- **catch 里带场景标签**：`中断提示回合失败（mode=${mode.name}，已兜住、进程继续）`；
- 同步抛（agent 桩没有 `handleMessage`）也接住并带 `mode=` 标签。

用例 ⑦ 断言：`const turn = agent.handleMessage(` + `turn.catch(` + `mode=${mode.name}` 三件都在，
并**全仓 grep** `modes.js` / `conversation.js` / `self_prompter.js` 三个文件，
确认没有其它"既没 `await`、也没 `.catch`、也不经 `guardTurn/_safeTurn`"的裸调（0 处）。

## R2 台账（captain 裁决：**保持丢弃，不改排队**）

**CORE-08 的"内部回合撞忙直接丢弃"是有意保留的已知取舍，不是遗漏。**

- 为什么不改成排队：排队会让「死亡提示」这类内部回合在积压后**延迟数秒**才播报
  （那时 bot 可能已经重生、重新干活了），语义比"丢一拍"更差。
- "丢一拍 + 玩家消息串行不丢"是本场景的最优解：内部回合是周期性提醒（下一拍还会来），
  玩家消息一条都不会丢（走 `_turnChain` 串行队列）。
- **可观测性要求已落实**：丢弃时**必留一行带场景的 warn**（原先文案不带来源，已加强）：
  ```
  [回合] 上一回合尚未结束，跳过这次内部回合（来源=self-prompt 目标循环|内部提醒, source=<前 40 字符>）
       —— 已知取舍：丢一拍优于排队延迟播报；玩家消息不受影响（走串行队列）
  ```
  用例 ⑥ 断言：返回 `false`、日志含 `跳过这次内部回合` + `来源=` + `source=` + `已知取舍`。
- 已知下界（接受）：极端情况下（上一回合长达数十秒）连续多拍内部提醒都会被丢弃，
  这段时间里"死亡/初始化/模式重提示"要等回合结束后的下一拍才会重新触发。日志里有痕迹，可查可数。

## R1/R7/R2 的验证

| 命令 | 结果 |
|---|---|
| `node --check src/agent/agent.js` / `src/agent/modes.js` | 通过 |
| `npx eslint src main.js`（cwd=`mindcraft/`） | exit 0 |
| `node tools/lint_hard.mjs` | PASS（`no-undef = 0 · no-floating-promise = 0`） |
| `node tools/preflight.mjs` | PASS |
| **`node tmp/r11_r1_taskend_unit.mjs`** | **31/31 PASS**（含 ⓪ 负控） |
| `node tools/unit_all.mjs`（**cwd=`mindcraft/`**） | **165/165 通过，5 跳过**（上一轮那 3 个 `mindserver.js` 夹具已由 t6 收口，本轮不再红） |
| 定点重跑：`r6_task_end_unit` / `task_pickup_unit` / `heartbeat_loop_unit` / `bot001_identity_unit` / `agent_failed_reply_unit` / `runtime_survival_unit` | 6/6 PASS |
| 回归：`tmp/r11_core_rest_unit.mjs`(62) / `r11_core01_conversation_unit.mjs`(16) / `r11_core02_03_guards_unit.mjs`(29) / `r11_perf08_bench.mjs`(量化 5 条) | 全 PASS（返工未破坏 t3/t7 的既有断言） |

## 返工涉及的文件（仅 3 个，均在本人写域内）

| 文件 | 改动 |
|---|---|
| `mindcraft/src/agent/agent.js` | `checkTaskDone()` 改成"进入闸 + 完成闸"两状态；记忆写入与收场解耦；`start()` 补 3 个状态位；CORE-08 丢弃日志加场景标签 |
| `mindcraft/src/agent/modes.js` | 第 8 处裸 async `handleMessage` 补 `try` + `.catch`（带 `mode=` 场景标签） |
| `tmp/r11_r1_taskend_unit.mjs` | 新增用例（31 条断言，含负控） |

---

# r12：R3 重入断言 + R5 立即 flush

> 来源：verifier 在 `t13`/`t21` 复核里点名的两条**低危加固**（captain 裁定"值得做"）。
> 只改两个文件：`mindcraft/src/agent/agent.js`、`mindcraft/src/agent/history.js`。
> 两条都**不是修 bug**（现状无缺陷，verifier 已核实），而是把"将来容易踩的坑"变成
> "可检测、可暴露、有日志"的约束。因此判据一律是"**生产语义不变**"。

## R3：回合内嵌套调用 `handleMessage` 的死锁面

### R3.1 为什么需要（现状无 bug，但无防线）

`handleMessage()` 把所有回合串到同一条 `_turnChain`（CORE-08 的回合闸）。如果将来有人在
**某一回合内部**写：

```js
await this.handleMessage('system', '…');   // ← 同链自等死锁
```

内层回合会被排到 `_turnChain` **队尾**，而队头正是"正在 `await` 内层的这个回合"
⇒ 外层等内层、内层等外层 ⇒ **进程不死、但她再也不动**（心跳照跑、面板显示在线），
是最难查的一类。

verifier 已核实当前调用图**没有自等**：`conversation.js` 的 4 处、`agent.js` 的两处、
`modes.js` 的那处，都是**不 await** 的 `_safeTurn` / `guardTurn` / 裸调用；
`agent.js` 里唯一的 `await this.handleMessage(...)` 在 `start()` 的初始化阶段、**不在回合内**。
所以今天没有缺陷 —— 但没有任何东西阻止将来有人这么写。

### R3.2 做法：用 ASL 判"调用链"，不是用计数器判"忙不忙"

| 落点 | 内容 |
|---|---|
| `agent.js:93` | `const turnContext = new AsyncLocalStorage();` —— 回合上下文 |
| `agent.js:102` | `STRICT_TURN`：`AGENT_STRICT_TURN=1/true/yes/on` ⇒ 严格；`0/false/no/off` ⇒ 关闭；未设置时看 `NODE_ENV === 'development'` ⇒ 严格，否则**不严格** |
| `agent.js:110` | 导出 `isStrictTurnMode()`（用例/排障可断言当前模式） |
| `agent.js:959-967` | `_runTurnExclusive()` 把**整个回合**（含它内部所有 await）包进 `turnContext.run({inTurn:true, agent, source}, …)`；`finally` 复位镜像计数 `_inTurn` |
| `agent.js:895-909` | `handleMessage()` 最前面：`turnContext.getStore()` 命中且 `store.agent === this` ⇒ 是**回合内嵌套** |

**为什么必须用 `AsyncLocalStorage`，计数器不够**（这点是这个方案的关键）：
一个 `_inTurn > 0` 的计数器分不清两种完全不同的情况 ——

- 「回合**内**嵌套调用」：危险，要报；
- 「**别处**的并发调用」（心跳里自提示催一句、玩家聊天）：完全正常，CORE-08 就是靠队列让它们串行。

两者都会让计数器 > 0，用计数器会对**每一次正常并发**误报（玩家一说话就 error，反而把日志弄脏）。
ALS 沿 async 调用链传播，能精确回答"我这个调用是不是从**当前这个回合**里发出来的"。
用例 ③ 专门钉住这条：外部并发调用**不**报错。

顺手的前提：判据带上 `store.agent === this` ⇒ 只对**同一个 agent** 判嵌套；
"A 的回合里调 B 的 handleMessage"是合法的跨 agent 调用，不报。

### R3.3 检测到之后怎么办（生产不打断）

- **非严格（生产默认）**：`console.error` 一条，**照原逻辑继续**。文案写清三件事：
  这是嵌套、后果是"`_turnChain` 同链自等死锁"、约束是"**回合内禁止 `await handleMessage()`"，
  并给出替代（`guardTurn`/`_safeTurn` 不 await，或 `setTimeout` 脱离本回合的调用链）。
  日志带 `source=` 与 `外层回合 source=` 两个上下文。
- **严格（`AGENT_STRICT_TURN=1` / DEV）**：直接 `throw`。
  抛点在**进队列之前** ⇒ 不会真的把队列卡住（测试里可以安全地 `await` 去接这个错）。

> 这是一条**约束性断言**，不是行为改动：生产上"有 bug 时多一行 error + 行为不变"，
> 比"当场炸掉一只正在干活的 bot"划算得多。

## R5：玩家发言立即落盘（合并窗口对它破例）

### R5.1 问题

PERF-08 的 500ms 合并窗口把"每条消息一次 20KB 同步写"压成"每 500ms 最多一次"，
代价是**窗口内被 SIGKILL/断电会丢那一次写入**（最多 500ms 的记忆）。
verifier 的观察成立：**丢什么都不能丢玩家刚说的话** —— 那是唯一的输入来源；
丢了她重启后完全不知道玩家说过这句，而且面板/日志里都看不出来。

### R5.2 做法：只对"玩家发言"这一条路径破例

| 落点 | 内容 |
|---|---|
| `agent.js:1584-1587` | 纯函数 `shouldFlushMemoryFor({isInternal, fromOtherBot})` ⇒ `!isInternal && !fromOtherBot`（玩家本人发言） |
| `agent.js:1086-1091` | `await this.history.add(source, message)` 之后按它分流：`flushMemoryNow()`（同步立即写） / `saveMemoryQuietly()`（窗口） |
| `agent.js:1600-1618` | `saveMemoryQuietly()` 的文档补上"两条例外"（`cleanKill` 与 R5 玩家发言） |
| `history.js:366-370` | `save()` 的文档点明：写盘是**同步**的 ⇒ `flushMemoryNow()` 一返回，磁盘上就是最新内容；**若将来改成流式/异步写，R5 的保证会静默失效**，必须同步改 flush 语义 |

**为什么这条不抹掉 PERF-08 的收益**（判据是"粒度"，不是"全部"）：

- 命令循环里那一处 `saveMemoryQuietly()`（原 `agent.js` 命令循环末尾）**仍然走窗口** ——
  那才是 PERF-08 收益的大头（每次命令迭代一次落盘）；
- 内部提示（死亡/模式重提示/自提示催prompt）、别的 bot 的消息 **仍走窗口** ——
  它们**可重建**（下一拍会再来），丢了不影响"她知不知道玩家说过什么"；
- 只有"玩家本人发言"这一条立即写。玩家发言的频率天然受人类打字速度限制（远低于命令循环），
  额外同步写的量级可以接受。

**为什么说"能区分消息来源"**：`_handleMessageTurn` 里 `is_internal`（`opts.internal === true`）
与 `from_other_bot`（`convoManager.isOtherAgent(source)`）本来就已算好（BOT-001 的身份判据），
R5 只是复用它们 —— **不需要新增任何来源推断**，也就没有"猜错来源"的风险。

## 验证

### 新增用例 `tmp/r11_r3_r5_unit.mjs`（24/24 PASS）

| 组 | 断言 |
|---|---|
| R3 前置 | 默认进程**不是**严格模式（未设 `AGENT_STRICT_TURN`、`NODE_ENV` 非 development） |
| R3① 非严格 | 回合内 `void` 嵌套调用：**不抛**、外层回合照常返回 `outer-done`；`console.error` **捕获到**"回合内嵌套调用 handleMessage"；文案含 `自等死锁` 与 `回合内禁止 await handleMessage`；带 `source=`/`外层回合 source=` 两个上下文；回合结束后 `_inTurn === 0` |
| R3② 严格 | 设 `AGENT_STRICT_TURN=1` 后**重新导入**模块（`?strict=1` 让 ESM 重新求值）：`isStrictTurnMode()===true`；嵌套调用**直接抛**（被测试捕获、不是 unhandled）；抛错文案与 error 日志同源；抛错发生在**进队列之前** ⇒ 外层回合仍完成、`_turnBusy===false`、`_inTurn===0` |
| R3③ 不误报 | 一个回合挂起时从**外部**并发调 `handleMessage`：**不**出现"回合内嵌套"日志（证明 ALS 判的是调用链，不是计数器），且两次调用仍被正常串行执行 |
| R5④ 真值表 | 玩家发言 ⇒ `true`；内部回合 ⇒ `false`；别的 bot ⇒ `false`；缺省/空参 ⇒ 保守 `true` |
| R5⑤ 机制 | 用**真 `History`**（`MC_BOTS_ROOT` 指到 `tmp/`）：`saveMemoryQuietly()` 后文件**不含**新内容（窗口生效）→ 700ms 后含（收益仍在）；`flushMemoryNow()` 返回后文件**立刻**含玩家发言；flush 后无挂起计时器；flush 会**取消**待落盘的窗口 ⇒ 窗口到点后**不再多写一次**（`save` 调用数不增长） |
| R5⑥ 接线 | 静态断言：`await this.history.add(source, message);` 之后紧跟 `if (this.shouldFlushMemoryFor({ isInternal: is_internal, fromOtherBot: from_other_bot }))`；两个分支分别在；`saveMemoryQuietly()` 仍有其它调用点（命令循环，窗口收益未被抹掉） |

### 命令与结果

| 命令 | 结果 |
|---|---|
| `node --check src/agent/agent.js` / `src/agent/history.js` | 通过 |
| `npx eslint src/agent/agent.js src/agent/history.js` / `npx eslint src main.js`（cwd=`mindcraft/`） | 均 exit 0 |
| **`node tmp/r11_r3_r5_unit.mjs`** | **24/24 PASS** |
| `node tmp/r11_r1_taskend_unit.mjs` | 31/31 PASS |
| `node tmp/r11_core_rest_unit.mjs` | 62/62 PASS |
| `node tmp/r11_core01_conversation_unit.mjs` / `r11_core02_03_guards_unit.mjs` | 16/16、29/29 PASS |
| `node tmp/r11_perf08_bench.mjs` | 量化口径 5/5 PASS |
| `node tools/unit_all.mjs`（**cwd=`mindcraft/`**） | **164/165 通过，5 跳过**；唯一失败 `test_codes` 见下 |

**关于 `test_codes` 失败（不是本单造成）**：它报 `未注册错误码 BUDGET`，来源是
`src/agent/library/executor.js:1197` 的 `lastErr === 'BUDGET'` —— 那是**另一位队员 r12/t25 的
在飞改动**（该文件当前 `+118/−17`），把 plan3D 的内部码 `BUDGET` 从"一律压成 NO_PATH"
改成"比较后折成 NO_PATH"。本单**未改** `executor.js` / `contract.js`（diff 为零），
且我这两个文件的 diff 里**没有引入任何错误码**（`grep` 新增行无 `'[A-Z_]{4,}'` 常量）。
需要该文件的 owner 收口时二选一：把 `BUDGET` 登记进 `contract.CODES`，
或让扫描器忽略"与内部码做比较"的位置（`=== 'BUDGET'` 不是 `fail('BUDGET')`）。

### 顺带修的一处**旧用例**的误报

`tmp/r11_core02_03_guards_unit.mjs` 的"裸 async 调用"分类器原来不剥**字符串字面量**，
于是 R3 新加的日志文案（模板字符串里正好含"回合内嵌套调用 handleMessage()"）被它当成
一次"裸调用"报红。已在用例侧加 `stripStrings()`（只影响断言口径，不影响生产代码），
改后 29/29。

## 两条加固的取舍台账

| 项 | 取舍 | 理由 |
|---|---|---|
| R3 非严格模式只记 error、继续跑 | **不改生产语义** | 加固的目的是"让未来的人立刻看见"，不是"让有 bug 的 bot 当场停摆"。严格模式留给测试期（`AGENT_STRICT_TURN=1`） |
| R3 用 ALS 而非计数器 | 每回合一次 `run()` 的微秒级开销 | 计数器无法区分"嵌套"与"正常并发"，会误报每一次玩家发言 |
| R5 只对玩家发言破例 | 保留 PERF-08 的窗口收益 | 玩家发言受人类打字速度限制（低频），命令循环/内部提示才是落盘大头且可重建 |
| R5 未做"每条消息都 flush" | 明确拒绝 | 那等于把 PERF-08 完全回滚（20 条消息从 2 次落盘回到 20 次，见 §4.1 的量化表） |

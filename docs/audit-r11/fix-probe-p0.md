# 控制面 P0 修复与探针记录（t6）

> 任务：`t6 控制面 P0：PERF-01/05 + CORE-05/06/10`（R11 审计，依据 `00-全局扫描报告.md` §2 P0-4 / §3.1 P1-B）
> 写域：`mindcraft/src/agent/mindserver_proxy.js`、`mindcraft/src/mindcraft/mindserver.js`、
> `mindcraft/src/agent/library/terrain3d.js`（仅失败记忆清理接线 + 面板地形读路径）
> 执行者：control-plane · attempt `e53cd340-4cd7-44bd-a2a9-263814296806`
> 口径：**不 commit / 不 push / 不跑 `-Apply` / 不写生产存档**；所有验证都在临时目录里建库。

---

## 0. 一句话结论

| 编号 | 原来 | 现在 | 证据 |
|---|---|---|---|
| **PERF-01** | `get-terrain` 全表物化 + 同一数组遍历 3 遍 + base64，跑在主线程 | bbox/行数交给 SQL 聚合、LOD 在 SQL 侧过滤、按 x 切片**边读边写**定长数组（每片让出事件循环）、行数硬上限 30 万（超了自动抬 LOD），`ttlMs` 有限 | 36 万行全库：**132.4MB → 31.4MB 峰值，457ms → 340ms**；与旧算法**逐字节等价** |
| **PERF-05** | `pruneFails` 生产零调用 ⇒ `fail` 表只增不清；面板 `readFails(ttlMs:Infinity)` 全表读 | 每 5 分钟真调 `pruneFails`（定时器 `unref`）+ 行数上限 5 万按 `last_at` 淘汰；面板改 SQL 端 `WHERE last_at>=? … LIMIT 3000` | `startFailPruner` 实测删行；接线幂等用例 PASS |
| **CORE-05** | 重连后 re-register 失败只打日志 ⇒ bot **假在线** | 失败**不置** `connected`、看门狗保持有效；1/2/4/8/16s 退避重试上限 6 次；到顶 `cleanKill` 交父进程重拉；成功才置位并清看门狗 | 离线假 socket：failure→connected=false+重试计时器；到顶→cleanKill；成功→connected=true+清 `_killTimer` |
| **CORE-06** | `callback(null)` 被当成功 ⇒ 缓存帧被清还标"新鲜" | agent 侧失败回 `{ok:false,error}`；控制面判据 `isFreshStateHit()`：有 `ok` + 有 state 对象 + 非失败形状，否则沿用上一帧 + `sampleStale:true` | 真实抛错用例：ack `{ok:false,error:"Cannot read properties of undefined (reading 'entity')"}`；判据把 null/`{ok:false}`/超时全判"不新鲜"，真状态不误伤 |
| **CORE-10** | 路径硬编码 `./bots/<name>/memory.json`，`bytes` 用字符数 | 路径走 `botsRootOf()`，身份用 `agent.name`，`bytes = Buffer.byteLength(raw,'utf8')` | 中文记忆：`bytes=136 / 字符数=98`（差 38）；`MC_BOTS_ROOT` 生效 |
| **CORE-02 ⑦** | `send-message` 里裸调 async `respondFunc`，try/catch 是假保护 | `_onSendMessage()`：显式 `.catch` 记栈，**故意不 await** | 拒绝用例：无 `unhandledRejection`，日志含栈 |

---

## 1. PERF-01：`get-terrain` 的 `mode=full` 全表装载

### 1.1 改前的确切问题（对照 `perf.md` §PERF-01）

`mindserver_proxy.js` 旧 `get-terrain`：
1. `mode=full` 给 `x0..z1 = ±30000` ⇒ `boxSurfaces()` = `stmts(db).box.all(...)` = **整表物化成 JS 行对象**；
2. 同一个 `rows` 数组走 **3 遍**（①算 bbox ②LOD 过滤进 `keep` ③填 typed array）；
3. `readFails(dir, { ttlMs: Infinity })` ⇒ 每次刷新地图**全表读** `fail`；
4. 两处 `toString('base64')` ⇒ 再 ×1.33 + 整串拷贝；
5. 全程同步跑在 **agent 主线程**（心跳/1Hz 状态停摆）。

### 1.2 现在的实现（分两层）

**terrain3d.js（新增，全部是新增函数，未改任何既有函数语义）**

| 行 | 符号 | 作用 |
|---|---|---|
| `:110` | `SURF_GRID_MAX_ROWS = 300000` | 单次响应行数**硬上限** |
| `:112` | `SURF_PAGE_ROWS = 6000` | 每片目标物化行数（峰值内存 / 让出事件循环的粒度） |
| `:631` | `surfExtent(baseDir, box)` | **一次 SQL 聚合**出 bbox + 总行数，不物化行 |
| `:670` | `surfGrid(baseDir, opts)` | 面板地形的**唯一读路径**：SQL 聚合 bbox → SQL 侧 LOD 计数 → 按 x 切片边读边写 → 每片 `setImmediate` |
| `:269/:275/:285` | `boxExtent` / `boxKept` / `boxPage` | 上述三条语句（`boxPage` 是 `x BETWEEN ? AND ?` 的**切片**查询） |

- **bbox 交给 SQL**：`SELECT COUNT(*), MIN(x),MAX(x),MIN(z),MAX(z),MIN(y),MAX(y) FROM surf WHERE …`
- **LOD 交给 SQL**：`(x - x0) % lod = 0 AND (z - z0) % lod = 0`（与旧 JS 过滤**同一判据**：只按 (x,z) 取样，保留该列所有 y）。
  分配前能拿到**精确**行数；只有"总行数已超上限"时才逐个 LOD 试算（`total ≤ maxRows` 时直接用总行数当上界，省一次全表级 COUNT）。
- **遍历 3 → 1**：算 bbox（SQL）、LOD 过滤（SQL/切片内一次 `%`）、填数组（同一次循环）合为一体。
- **边读边写 + 让出**：`for (let xs = bx0; xs <= bbox.x1; xs += sliceW)`，每片一次 `await new Promise(r => setImmediate(r))`。
- **硬上限**：`> maxRows` 自动抬 LOD（≤8），抬到头仍超 ⇒ `ok:false` + 可读原因（`地形数据过大：N 个面超过单次上限 … 请缩小半径`），前端 `terrain.stats` 直接显示该 reason。
- **为什么是 x 切片而不是 keyset 分页**（实测记录，供 t9 复用）：36 万行全库扫描
  - `LIMIT/OFFSET` 与 `(x,z,y) > (?,?,?)` keyset：**1360–1373ms / 90 页**（查询计划只落到 `SEARCH surf USING PRIMARY KEY (x>? AND x<?)`，每页重扫一大段）；
  - x 切片：**181ms / 938 片**（每片都是干净的主键 range seek）；
  - 单次 `.all()` 全表：242ms，但它正是要消灭的内存峰值。

**mindserver_proxy.js**

- `:211-273` `get-terrain` 处理器整体重写：`t3.surfGrid(mapDir, {...box, lod})` 一次拿齐 `bbox/origin/dtype/count/pos/types/lod`；
  `readFailsInBox(...)` 取失败点；仍以 base64 返回（`pos`/`types` 两个字段名与语义**未变**，`dtype`/`count`/`origin`/`bbox`/`ms` 全在），新增 `lod` 为**实际生效**的 LOD 与 `lodEscalated` 标志。
- 面板契约**逐字节未变**：`tmp/surf_grid_probe_p0.mjs` 第 6 节按 `web/src/stores/terrain.ts` 的解码口径（dtype→Int16/Int32、`count` 个三元组、每维 + origin、`types[i]`）解回来，与 legacy 的面集合**完全一致**（998 面 / `dtype=int16`）。

### 1.3 实测数据

`tmp/surf_grid_probe_p0.mjs`（临时库，600×600 列 = **36 万行**，`mode=full` 等价 bbox，`--expose-gc`）：

```
[big] 360k 行全库扫描（lod 自动抬到 2，输出 90000 行）
[big] 旧路径: 457ms 堆峰值 +132.4 MB   ← boxSurfaces 物化 36 万个行对象
[big] 新路径: 340ms 堆峰值 +60.8 MB    ← 同进程 A/B（含旧路径残留垃圾）
```

隔离测量（`tmp/surf_mem_probe.mjs`，独立进程只跑新路径）：

```
heap live after: +25.8MB ; peak during: +31.4MB ; after gc: 0.2MB     ← SURF_PAGE_ROWS=3000
heap live after: +33.0MB ; peak during: +39.6MB                        ← SURF_PAGE_ROWS=20000(旧设定)
最终取 6000：peak during ≈ +31MB，耗时与 20000 持平
```

⇒ **峰值内存约为旧路径的 1/4（132.4MB → 31.4MB），耗时也更低**（省掉了 36 万个行对象 + 两遍全量遍历）。
`SURF_GRID_MAX_ROWS` 再给一道**绝对上界**：无论库多大，单次响应不会超过 30 万行。

---

## 2. PERF-05：`pruneFails` 是死代码 + `fail` 表无界增长

### 2.1 接线（生产调用点）

| 位置 | 内容 |
|---|---|
| `terrain3d.js:968` | `startFailPruner(baseDirOrGetter, {everyMs, ttlMs, maxRows})`：`setInterval` 每 5 分钟调一次 `pruneFails`，**`timer.unref()`**，返回幂等 `stop()`；`baseDirOrGetter` 允许传函数（bot 未就绪返回 null 则跳过这一轮） |
| `mindserver_proxy.js:386` | `connect()` 末尾 `this._startFailPruner()` —— **生产路径的真实调用点**（原来零调用者） |
| `mindserver_proxy.js:507` | `_startFailPruner()`：动态 import terrain3d，传入 `() => mapDirOf(this.agent.bot)`；幂等（已装则跳过）；失败只 warn |
| `mindserver_proxy.js:592` | `shutdown()` 里停表（定时器本身已 `unref`，这里只是干净退出） |

### 2.2 `ttlMs` 收敛 + 行数上限

- 面板（原 `ttlMs: Infinity`）→ `FAIL_PANEL_TTL_MS = 30 分钟`，并由 `readFailsInBox()`（`terrain3d.js:864`）在 **SQL 端**做 `WHERE last_at >= ? AND x/z 范围 ORDER BY last_at DESC, hits DESC LIMIT ?`（`failBox`，`:290`）——不再"先全表读进 Map 再线性扫到 3000 条"。
- `pruneFails()`（`:935`）在 TTL 删除之外增加**行数上限兜底** `maxRows = FAIL_MAX_ROWS(50000)`，按 `last_at` 淘汰最旧。
  - 实现细节（踩过的坑，记下来）：一开始用"取第 N 新的 `last_at` 再删更旧的"，`last_at` 在**同一毫秒会重复**（实测 `maxRows=20` 却剩 52 行）；改为按**整行集合**判定 `WHERE (x,z,y) NOT IN (SELECT x,z,y FROM fail ORDER BY last_at DESC LIMIT ?)`，条数精确。
  - 原有单测语义不变：`tools/terrain3d_unit.mjs` `PASS pruneFails 删除过期行 removed=1 left=1`（4/4 通过）。

---

## 3. CORE-05：重连后重新注册失败 ⇒ 假在线

### 3.1 改前

```js
this.socket.on('connect', () => {
    if (this.connected) return;
    this.connected = true;                        // ← 先认定"已连上"
    if (this._killTimer) { clearTimeout(this._killTimer); this._killTimer = null; }
    ...
    this.socket.emit('get-settings', this.name, (response) => {
        if (response?.error) { console.error('Re-register failed:', response.error); return; }  // ← 到此为止
```

失败后：`connected === true`、`_killTimer` 已清 ⇒ 服务端不认为她在游戏里（`chat-message` 不路由）、120s 看门狗也失效 ⇒ **永久假在线**。

### 3.2 改后（`mindserver_proxy.js`）

| 行 | 内容 |
|---|---|
| `:18-23` | `REREGISTER_MAX_ATTEMPTS=6` / `BACKOFF_BASE=1000ms` / `BACKOFF_MAX=16000ms` |
| `:100-103` | 首连**不再**置 `connected`；改置中间态 `this.registering = true` |
| `:113-116` | `disconnect` 清 `registering` 与待重试计时器（不对死 socket 空转） |
| `:133-139` | 重连 `connect` 事件 → `_reregister()`（`connected \|\| registering` 时直接返回，幂等） |
| `:533` | `_reregister()`：失败 **不置** `connected`、`registering=false`、按 1/2/4/8/16s 退避重试（计时器 `unref`），`attempt > 6` ⇒ `agent.cleanKill('Re-register failed after retries…')`（父进程重拉）；成功 ⇒ 补发 `connect-agent-process` + `login()` + `connected=true` + 清 `_killTimer` |
| `:362-379` | 首次注册块同样改成"注册成功才 `connected = true`"（与重连路径同一口径） |

### 3.3 验证（离线，假 socket）

`tmp/core_p0_probe.mjs`：
- `get-settings` 回 `{error:'identity-unbound'}` ⇒ `connected===false`、`registering===false`、**排出了可 unref 的退避计时器**、日志含 `1/6` 与"看门狗仍然有效"；
- 把 `_reregisterAttempts` 顶到 6 再失败 ⇒ `cleanKill('Re-register failed after retries…')` 被调用；
- ack 正常 ⇒ `connected===true`、`_killTimer===null`、补发 `connect-agent-process`、触发 `login-agent`。

---

## 4. CORE-06：取状态失败被当"成功空状态"

### 4.1 产生端（`mindserver_proxy.js:457` `_replyFullState`）

```js
callback({ ok: false, error: String(error?.message ?? error) });   // 原来是 callback(null)
```

- 失败**显式**表达（`{ok:false, error}` 不是 state 形状），并保留 `console.error`；
- 空返回值（`!state || typeof !== 'object'`）也按失败处理（`empty_state`）。
- 抽成方法的理由：离线用例要能直接驱动这条路径（`get-full-state` 的 socket 注册在 `:281`，只做一次调用）。

### 4.2 消费端（`mindserver.js:3251` `isFreshStateHit` + `:3305`）

```js
export function isFreshStateHit(hit) {
    const s = hit?.state;
    return !!(hit?.ok && s && typeof s === 'object' && s.ok !== false && s.error === undefined);
}
```

- 为什么不是裸 `hit?.ok`：`ok` 只表示"ack 回来了"，`callback(null)` 也算 ok；
- 为什么还要 `s.ok !== false && s.error === undefined`：失败 ack 本身是**对象**（`{ok:false,error}`），只判 `typeof === 'object'` 会把它当新鲜；
- 不满足 ⇒ 走 `else if (agent.last_state)` 分支：**沿用上一帧** + `sampledAt: last_state_at` + `sampleStale:true`；`last_state` 不再被 `null` 覆盖（下一轮仍有帧可回放）；
- 全都没有时才发 `{error}`（并把 `hit.error` 也带上）。

### 4.3 验证

- 真实抛错：`serverProxy.agent = {}` ⇒ `getFullState` 抛 `TypeError: Cannot read properties of undefined (reading 'entity')` ⇒ ack = `{ok:false,error:"Cannot read properties of undefined (reading 'entity')"}`；
- 判据：`{ok:true,state:{ok:false,error}} → 不新鲜`、`{ok:true,state:null} → 不新鲜`、`null → 不新鲜`、`{ok:false,reason:'state timeout'} → 不新鲜`、真 FullState → **仍新鲜**（未误伤）。

---

## 5. CORE-10：`get-memory` 绕开 `botsRootOf()` + 字符数冒充字节数

`mindserver_proxy.js:477` `_memorySummary`（原 `:349-366` 内联）：

| 项 | 改前 | 改后 |
|---|---|---|
| 路径 | `` `./bots/${name}/memory.json` ``（cwd 相对、绕开 `botsRootOf()`） | `` `${botsRootOf()}/${name}/memory.json` ``（`:487`，与 `history.js:64` 同一个根，`MC_BOTS_ROOT` 生效） |
| 身份 | `bot?.username \|\| bot?.entity?.name \|\| agent.name` | `agent?.name \|\| bot?...`（与 `History.name` 统一；不用 `bot.username` 拼路径） |
| 字节 | `raw.length`（字符数） | `Buffer.byteLength(raw, 'utf8')`（`:492`，与 `capSize` 的 20KB 口径一致） |

验证（`tmp/core_p0_probe.mjs`，`MC_BOTS_ROOT` 指向临时目录，文件名含中文）：

```
[core10] path=<tmp>/记忆测试bot/memory.json
[core10] bytes=136 / UTF-8 期望=136 / 字符数=98
PASS CORE-10 bytes ≠ 字符数（不是字符数冒充）  差 38
PASS CORE-10 路径统一走 botsRootOf()（MC_BOTS_ROOT 生效）
PASS CORE-10 身份来源与 History 一致（用 agent.name）
PASS CORE-10 缺失文件 → memory_not_found + 正确路径
```

---

## 6. CORE-02 第 ⑦ 处（追加写域）+ 一处相邻出口

### 6.1 第 ⑦ 处：`send-message`

- 原：`mindserver_proxy.js:159-165`（`verify.md` 原口径 `:138-144`）`try { this.agent.respondFunc(...) } catch {...}` —— `respondFunc` 是 **async**（`agent.js:529`），rejection 不进 catch ⇒ 假保护。
- 现：注册点 `:169` → `_onSendMessage()` `:432`：
  - `const running = this.agent.respondFunc(data?.from, data?.message);`
  - `if (running && typeof running.catch === 'function') running.catch(e => console.error('[send-message] respondFunc 失败（已隔离，记栈不静默）:', e?.stack ?? String(e)));`
  - **故意不 await**（代码注释写明理由：一次对话回合是长任务，socket 回调 await 它会把后面的 `chat-message`/心跳堵住）；
  - 同步抛仍由外层 try/catch 接住；返回非 Promise（测试桩）不报错；
  - 明确写了"这是**这一处**的本地兜底，不依赖 agent 子进程入口的 process 级网"。
- **行号（供 verifier 核对 `fix-core-killchain.md` §2.3）**：调用点 `:169`，实现 `:432-452`。

### 6.2 顺带接住的相邻出口（同一杀伤链，同文件）

`mindserver_proxy.js:141-145` 原为裸调 async `convoManager.receiveFromBot`（`conversation.js:244` 是 `async`）。
现注册点 `:145` → `_onChatMessage()` `:398-424`：显式 `.catch` 记栈 + 同步抛兜底 + 故意不 await。
**只改了这一个调用点，`conversation.js` 一个字没动**（该文件归 core-agent）。

> 说明：这一处不在报告列的 7 处里，但它和 ⑦ 是**同一个出口类**、且在**我的写域**内。
> 若 core-agent 的"分类判定"扫描器会扫 `mindserver_proxy.js`，此处的 `bare` 计数现在也应为 0。

### 6.3 验证

```
PASS CORE-02#7 respondFunc rejection 被 .catch 接住（无 unhandledRejection）
PASS CORE-02#7 失败被记录（含栈），不是静默吞掉
PASS CORE-02#7 同步抛仍由外层 try/catch 接住
PASS CORE-02 chat-message（receiveFromBot）rejection 已接住，无 unhandledRejection
PASS CORE-02 chat-message 失败被记录（含栈）
```

---

## 7. 验证命令与结果（全部实跑）

| 命令 | 结果 |
|---|---|
| `node --check src/agent/mindserver_proxy.js` `src/agent/library/terrain3d.js` `src/mindcraft/mindserver.js` | 全部 0（语法通过） |
| `npx eslint src/agent/mindserver_proxy.js src/agent/library/terrain3d.js src/mindcraft/mindserver.js` | 0 输出 / exit 0（无告警） |
| `node tools/lint_hard.mjs` | `✓ no-undef = 0 · no-floating-promise = 0（扫 190 个文件）` |
| `node tools/terrain3d_unit.mjs` | `4/4 通过`（含 `pruneFails 删除过期行`、`fail TTL 生效`） |
| `node --expose-gc tmp/surf_grid_probe_p0.mjs` | `13/13 通过`（等价性 3×3、空盒、SQL bbox、A/B 内存、抬 LOD、硬上限拒绝、`readFailsInBox`、`pruneFails` 上限、`startFailPruner` 真的跑 + unref、base64 契约往返） |
| `node tmp/core_p0_probe.mjs` | `26/26 通过`（CORE-10/06/05/02⑦/02-相邻 + PERF-05 接线幂等） |
| `node tools/unit_all.mjs` | `161/165 脚本通过，5 跳过` —— 4 个 ❌ **全部属于他人写域/在飞改动**，见 §9 |

一次性脚本位置（临时探针，不入交付物清单）：
`mindcraft/tmp/surf_grid_probe_p0.mjs`、`mindcraft/tmp/core_p0_probe.mjs`、`mindcraft/tmp/surf_mem_probe.mjs`、`mindcraft/tmp/keyset_probe.mjs`、`mindcraft/tmp/iter_probe.mjs`、`mindcraft/tmp/phase_probe.mjs`。
**它们只在 `mkdtempSync()` 出来的临时目录建库，跑完即删，不碰 `mindcraft/bots`。**

---

## 8. 与 t9（terrain-perf）的交接 —— 请勿抹掉的新增面

t9（PERF-02/03/04/09/10/13）会大改 `terrain3d.js` 的读路径与 `executor.js`。本单在 `terrain3d.js` 里**只做了新增**，没有改任何既有函数的行为。t9 改这块时请保留：

| 符号 | 行 | 为什么必须留 |
|---|---|---|
| `surfGrid()` | `:670` | 面板 `get-terrain` 的**唯一**读路径（`mindserver_proxy.js:239`） |
| `surfExtent()` / `extentOf()` | `:631` / `:636` | bbox/行数的 SQL 聚合 |
| `readFailsInBox()` | `:864` | 面板失败点（`mindserver_proxy.js:248`），SQL 端 TTL+LIMIT |
| `startFailPruner()` | `:968` | PERF-05 的**生产接线**（`mindserver_proxy.js:386/507`）。t9 若重构 `pruneFails`，请保留其签名 `(baseDir, {ttlMs, now, maxRows})` 与"TTL + 行数上限"两层语义 |
| `SURF_GRID_MAX_ROWS` / `FAIL_BOX_LIMIT` / `FAIL_MAX_ROWS` | `:110/:114/:116` | 三个硬上限是"无界"类缺陷的判据，不要变成可配为 Infinity |
| `stmts()` 里的 `boxExtent/boxKept/boxPage/failBox/failCount/failTrim` | `:269-300` | 上述函数的依赖语句 |

**仍然保留但已不是面板路径**：`boxSurfaces()`（`:601`，`path_3d`/`map_query` 等仍在用，t9 或许会改它内部实现 —— 那是它的事，别改返回值形状）。`readFails()` 保持原语义（10 分钟 TTL，供寻路侧），**不要**把面板需求塞回它。

若 t9 要重写 `surfGrid` 的切片策略，建议保留两个已实测的结论：**x 切片 > keyset 分页**（181ms vs 1360ms / 36 万行）；**分页之间 `setImmediate` 让出**（这是"重活不堵心跳"的关键，别改回单次 `.all()`）。

---

## 9. 已知外部失败（不属于本单，未修）

`node tools/unit_all.mjs` 的 4 个 ❌，逐条归因（本单三个文件均不涉及）：

| 测试 | 失败断言 | 归因 |
|---|---|---|
| `web_dist_manifest_unit` | `产物绑定的源码指纹与当前 web/src 一致`（清单 `e6ed4489…` vs 当前 `3ae6197c…`） | **web-app** 正在改 `web/src/**`，`web-dist` 未重建（提示已写明要 `npm run build` + `sync_web_dist.mjs`） |
| `bot001_identity_unit` | `conversation.js 的内部调用点显式声明 internal`（`hasn't responded in…{ internal: true })` 正则不匹配） | **core-agent** 正在改 `conversation.js`（CORE 批次），我未触碰该文件 |
| `r4_misc_web_unit` | 单跑 `41 passed, 0 failed`（exit 0） | `unit_all` 并发跑时的瞬时态（他人在飞改动） |
| `runtime_survival_unit` | 单跑 `ALL PASS: 64 passed`（exit 0） | 同上 |

---

## 10. 残余风险

1. **`mode=full` 现在可能返回"抬过 LOD"的数据**（库 > 30 万行时）。已用 `lod`/`lodEscalated` 如实上报，但**前端目前不显示这两个字段**（`web/src/stores/terrain.ts` 只看 `count/bbox/dtype`）——用户可能以为拿到的是原分辨率。建议 web 侧在 `terrain.stats` 里加一句"已降采样 LOD=N"（属 web-app 写域，已在此记录）。
2. **`cleanKill` 依赖 `this.agent` 已就绪**。CORE-05 的到顶分支用 `this.agent?.cleanKill?.()`；若此刻 agent 尚未 `setAgent`（理论上不会，因为重连发生在连上之后），则只记日志不重拉。这是"宁可少杀不可误杀"的取舍，已在日志里写明"判定这只 bot 已不可用"。
3. **`startFailPruner` 的目录来源是 `mapDirOf(this.agent.bot)`**，中途换 bot/换存档时定时器沿用 getter、每轮重新取，不会指向旧目录；但**同一个进程不会为两个目录各起一个清理器**（当前一进程一 bot）。
4. **面板 `fails` 的 TTL 从"永久"收成 30 分钟**：若真机要用它看"很久以前的失败点"，需调大 `FAIL_PANEL_TTL_MS`（`mindserver_proxy.js:29`）。这是有意的口径收敛（`Infinity` 本身就是 PERF-05 的缺陷之一）。
5. `web/src/api/types.ts` 的 `TerrainResult` 尚未加 `lodEscalated?: boolean`（可选字段，不加也不影响运行时；属 web-app 写域）。

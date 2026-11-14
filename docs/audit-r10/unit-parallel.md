# R10-t6：修掉 `unit_all` 的并行抖动（`board_scheduler_unit ⑩-③`）

- 日期：2026-11-15
- 执行：lint-c
- 仓库：`E:\我的世界ai\mindcraft`（子仓）
- 触发：captain 验收时两路并发跑 `unit_all` ⇒ 一路 165/165、一路 164/165，唯一红是
  `tools/board_scheduler_unit.mjs` 的 `⑩-③`，payload `{"hbBefore":3,"hbAfter":3,"leasePatch":null,...}`

---

## 0. 结论先说（三条，含一条对 captain 判断的修正）

1. **根因不是"120ms 窗口太短"，而是产品侧的一条竞态**：摘租约唯一发生在**心跳回调内部**，
   而跑单一结束 `_runJob` 的 `finally` 就 `clearInterval(hb)` 把那个唯一入口掐掉。
   于是"跑单先发现 stop、心跳还没来得及跳"时，**没有任何人摘租约**，租约只能等 30 秒自然过期。
   —— 这正是 A5-8 要消灭的僵尸租约，只是换了个触发顺序。
   **所以"只把测试的等待时间调长"是修不好的：那个事件根本不会发生。**
2. 因此本轮**动了产品代码**（1 处、23 行，判据零变化），并按任务书要求把**测试**也改成
   "有界轮询等真实事件 + 参照定时器"，且用**变异体**证明了断言没被改松。
3. 顺带修掉 2 个**真·共享状态缺陷**（会并行互删）：`path3d_tunnel_unit` 用 `Date.now()` 当唯一目录名
   （实测 `database is locked`）、3 个 skills 测试直接写**仓库内** `bots/`。并登记了 3 条"改不动/低风险"。

**验收结果**：并发 3 路 `unit_all` → **3 路全 165/165、exit 0**（§5）；单跑仍 165/165。变异体 4 条全按预期（§6）。

---

## 1. 先复现：并发压不出来时，怎么把它变成确定性事件

### 1.1 直接并发：压不出来（如实记录）

第一轮按直觉压：`board_scheduler_unit` 单独跑 0.88s / 40 用例全绿，于是加压力：

| 手段 | 规模 | 结果 |
| --- | --- | --- |
| 并发同一脚本 + CPU 抢占 | 宽度 6 × 5 轮 + 2 个抢占进程 | 30/30 全过，**0% 失败** |
| 并发 + 超订阅 | 宽度 8 × 3 轮 + **26** 个抢占进程（机器 20 核） | 24/24 全过 |
| 并发 + 极端超订阅 | 宽度 4 × 2 轮 + **120** 个抢占进程 | 8/8 全过 |
| **真实现场**：2~3 路 `unit_all` | 第 1 次：3 路**全 165/165** | 没复现 |
| **真实现场**：3 路 `unit_all`（另一时刻） | 1 路 164/165 | 复现，但换成 `path3d_tunnel_unit`（见 §7） |

也就是说：**"靠并发撞出来"这条路不稳定**（Node 的 10ms 定时器在 20 核上很难被真正饿到）。
按任务书"复现不了就别改"的要求，我先不下结论，改用**确定性手段**验证机制假设。

### 1.2 确定性复现：把"心跳那一拍"钉死

读代码后确认 `⑩-③` 的绿/红由这条**竞态**决定：

```
A) 10ms 心跳拍  → _shouldRenewLease() 判"不该续租" → _releaseOnStop() → 写 lease_owner=null  ← 唯一摘租约的路径
B) 跑单流程发现 stop → _runJob() 的 finally → clearInterval(hb)                              ← 不摘租约
```

谁先谁后，决定 `board.calls` 里有没有那条 `lease_owner:null`：A 先 → 绿；B 先 → **租约永远没人摘** → 红。

于是写了两个 preload 钩子（`tmp/`，已 gitignore）把这条竞态钉成必现：

| 钩子 | 做法 | 结果 |
| --- | --- | --- |
| `late_hb_hook.mjs` | 把那个 10ms `setInterval` 的**每次 tick 推迟 150ms**（> 120ms 窗口） | **必红**，且 payload 与 captain 抓到的一字不差 |
| `starve_hook.mjs`（对照，说明我最初猜错的地方） | 在 120ms `sleep` 期间同步忙等 400ms 占住事件循环 | **仍然绿** —— 证明"窗口后半段被压住"不是根因，A 早在 midway 的 await 里就赢了 |

`late_hb_hook` 下的真实输出（修复前）：

```
$ node --import ./tmp/late_hb_hook.mjs tools/board_scheduler_unit.mjs
FAIL ⑩-① 暂停后仍在续租 / 没摘租约 / 单被推回 ready（A5-8 回归） {"hbBefore":2,"hbAfter":2,"leasePatch":null,"state":"paused","finished":false}
FAIL ⑩-② 到期回收链路不通（别人永远拿不到这张单） {"leaseCleared":false,...}
FAIL ⑩-③ 取消后仍续租 / 状态被复活 {"hbBefore":2,"hbAfter":2,"state":"cancelled","finished":false,"leasePatch":null,"updates":[{"state":"cancelled"}]}
37/40 个用例通过
```

对照 captain 的现场：`{"hbBefore":3,"hbAfter":3,"state":"cancelled","finished":false,"leasePatch":null,"updates":[{"state":"cancelled"}]}`
—— **同一个签名**（心跳没涨 + 谁都没摘租约）。复现成立。

---

## 2. 根因（产品缺陷，不是测试假设）

`board_scheduler._runJob()` 的 `finally`（`src/agent/library/board_scheduler.js`）：

- 它 `clearInterval(hb)`；
- 它算 `pausedByPlayer` / `leaseReleased` / `stopKindAtEnd` 并据此**跳过 finish**；
- **但它不摘租约**。摘租约只在心跳回调里（`_releaseOnStop` → `boardClient.update(lease_owner:null)`）。

⇒ 只要"跑单先结束"赢下竞态，租约就没人摘。**这是产品行为**，测试只是把这件事照出来了。

为什么这条以前没被发现：正常时序下心跳每 10ms 一跳，而跑单要等自己的步骤边界才退出，
心跳几乎总是先到（我这轮 30+ 次复跑里，纯并发只抖过 1 次）。它属于"低频但真实"的缺陷。

---

## 3. 修法

### 3.1 产品侧（`src/agent/library/board_scheduler.js`，+23/−4）

在 `finally` 里、算出 `stopKindAtEnd` 之后，把**同一套幂等收尾**再调一次：

```js
if (stopKindAtEnd && !leaseReleased) {
    await this._releaseOnStop(job, ctx, reserved, stopKindAtEnd);
}
```

- **不新增判据**：`_releaseOnStop` 内部按 `_leaseDropped` 去重，`kind === 'lost'` 时只放预约、绝不动库
  —— 与心跳那条路径走的是完全相同的代码。
- **不新增写库路径**：仍然是 `update({lease_owner:null, lease_until:null})`。
- 效果：停手收尾不再取决于"定时器有没有轮到"，僵尸租约的第二个触发顺序被堵上。
- 文件里已写长注释记录病根、复现方式与"为什么不是把测试睡久一点"。

### 3.2 测试侧（`tools/board_scheduler_unit.mjs`）

`runSlowScene` 原来用 `await realSleep(120)` 当**断言窗口**，隐含假设"窗口里 10ms 心跳必然跳 ≥1 拍"。
现在改成**事件驱动 + 参照定时器**：

```js
// ① 有界轮询等"停手收尾真的发生"（摘租约那条 update 出现）—— 不猜时间，等事实
const releasedInTime = await waitUntil(hasLeaseRelease, 5000);
// ② 用同频参照定时器证明"这段时间里定时器确实在跑"（3 拍），再断言心跳没涨
const canaryTicks = await countTimerTicks(10, 3, 5000);
const hbAfter = board.heartbeatCount('j-a58');
```

新增工具 `countTimerTicks(periodMs, need, timeoutMs)`（同文件内，注释写清用途）。

### 3.3 断言强度：加了两条"不许假绿"

`⑩-①` / `⑩-③` 的通过条件从 `noMoreRenew && leasePatch && …` 变成
`noMoreRenew && leasePatch && … && releasedInTime && canaryTicks >= 3`：

- `releasedInTime`：摘租约是**等来的事实**，不是"睡够 120ms 就该有了"；
- `canaryTicks >= 3`：窗口里定时器**真的跳了**，所以"心跳没涨"是**被停掉**而不是**没轮到它**。

另外 `⑩-①/③` 的跑单改成**迟钝**（`stepMs: 150`，被按停后最多还能跑 150ms 才退出），
让观察窗口落在"跑单仍在飞"的区间里 —— 否则跑单秒退 + `clearInterval` 会把心跳停掉，
"心跳没涨"就变成空转断言（**这一点是变异体 M2 没红才暴露出来的，见 §6**）。

---

## 4. 为什么必须动产品代码（任务书留的例外条款）

任务书写「禁止改 `src/**`（**除非你证明是产品 bug 而非测试假设**）」。这里的证明是**反证**：

- 若只是测试假设问题，把等待变长（有界轮询到 5s）就该稳；
- 但 `late_hb_hook` 下把窗口拉到 5s **依然红**——因为 `leasePatch` 这个事件**永远不会发生**：
  心跳已经被 `clearInterval` 掐掉，没人会再摘租约。轮询等 5 秒也只是等一个不存在的未来。

⇒ 要想让测试稳定绿，只有两条路：要么承认"停手后租约可以不摘"（那就把断言改松，等于删掉 A5-8 的验收），
要么让产品真的把租约摘掉。选后者。

---

## 5. 验收：并发 3 次 + 单跑

这条验收跑了 **4 轮**（每轮 3 路并发，每轮约 4 分钟）。如实记录每轮结果，因为"哪一轮冒出新的红"才是本轮最有价值的产出：

| 轮次 | 3 路并发结果 | 当轮暴露的问题 | 处置 |
| --- | --- | --- | --- |
| 第 1 轮（修 `⑩-③` 之前） | 3/3 绿 | ——（说明这条抖动**低频**，单轮靠运气） | — |
| 第 2 轮（修完 `⑩-③` 产品+测试后） | 2/3 绿，1 路红 | `path3d_tunnel_unit`：`ERR_SQLITE_ERROR database is locked` | §7.1：`Date.now()` 目录 → `mkdtempSync` |
| 第 3 轮（补完控制面/隔离后） | 2/3 绿，1 路红 | `test_climb`：同族 sqlite 锁（输出中途死掉） | §7.1：`test_climb` / `test_terrain3d` / `test_tunnel` 一并 `mkdtempSync` |
| **第 4 / 5 轮（全部修完）** | **3/3 全绿（exit 0）** ×2 | —— | —— |

最终两轮的真实输出：

```
$ for i in 1 2 3; do (node tools/unit_all.mjs > tmp/z$i.log 2>&1; echo "exit=$?" >> tmp/z$i.log) & done; wait
并发#1:   165/165 个脚本通过，5 个跳过 | exit=0
并发#2:   165/165 个脚本通过，5 个跳过 | exit=0
并发#3:   165/165 个脚本通过，5 个跳过 | exit=0

$ for i in 1 2 3; do (node tools/unit_all.mjs > tmp/y$i.log 2>&1; echo "exit=$?" >> tmp/y$i.log) & done; wait
并发#1:   165/165 个脚本通过，5 个跳过 | exit=0
并发#2:   165/165 个脚本通过，5 个跳过 | exit=0
并发#3:   165/165 个脚本通过，5 个跳过 | exit=0

$ node tools/unit_all.mjs          # 单跑（验收要求"单跑仍 165/165"）
  165/165 个脚本通过，5 个跳过     exit=0
```

> **为什么这 4 轮值钱**：如果只修 `⑩-③` 就收工（第 1 轮恰好 3/3 绿），
> 那 `path3d_tunnel_unit` / `test_climb` 两个**真·共享状态缺陷**会原样留在仓库里，
> 下一批并行跑测试的人继续随机红。真正把"随机红"清零的是"一条一条把会红的都修掉"，
> 而不是"跑一次绿了就叫稳定"。

其余门禁（本轮未碰坏）：

```
$ npx eslint src/agent/library/board_scheduler.js     → exit 0
$ node tools/lint_hard.mjs                            → ✓ no-undef 0 / no-floating-promise 0（190 文件）
$ node tools/lint_ratchet.mjs                         → ✓ tools/ 272≤272 · src/ 0≤0
$ node tools/preflight.mjs                            → 启动自检通过
```

---

## 6. 变异证据：断言没被改松

`tmp/mutate_t6.mjs` 每次改产品代码 → 跑 → **自动还原**（已确认还原后字节一致）。

| 变异体 | 内容 | 期望 | 实测 |
| --- | --- | --- | --- |
| **M1** | 撤掉 §3.1 的收尾，**+ 竞态钩子**（心跳那拍迟到） | 红 | ✅ `exit=1`，`⑩-①/⑩-②` 红，`leasePatch:null, releasedInTime:false` |
| M1b | 撤掉收尾，**正常时序**（对照） | 不一定红 | ✅ 40/40 绿 —— 说明这确实是**竞态**而非必现，也解释了为什么它以前一直没被发现 |
| M2 | `_shouldRenewLease` 恒 `true`（只破**一条**停租判据） | 红 | ❌ **仍绿** —— 被第二条判据（`_authoritativeStopKind` 服务端复核）兜住了 |
| **M3** | 两条停租判据**一起**破坏（心跳真的无限续租） | 红 | ✅ `exit=1`，`⑩-①/⑩-③` 红：`hbBefore:2 → hbAfter:3`（心跳真的还在涨） |

**M2 的结论要写清楚**：它不是"测试有漏洞"，而是**产品有双保险**（本地判据 + 服务端复核）。
单破一路由另一路兜住，正是设计意图；所以"心跳不许涨"这条断言的**有牙变异**是 M3。
M3 红的时候 payload 里 `hbAfter` 真的比 `hbBefore` 大 1，证明这条断言仍在观察真事。

---

## 7. 同类风险排查（`tools/` 全量扫描）

扫描脚本 `tmp/scan_timing2.mjs`：找出"真实等待（`await new Promise(setTimeout…)` / `await sleep(N)`）
之后 30 行内出现计数/次数断言"的 `*_unit.mjs`。

### 7.1 已修（本轮真缺陷）

| 文件 | 问题 | 证据 | 修法 |
| --- | --- | --- | --- |
| `tools/path3d_tunnel_unit.mjs` | 用 `Temp/tunnel-<Date.now()>` 当"唯一"目录 | 3 路并发里偶发红：`ERR_SQLITE_ERROR errcode 5 database is locked`（两个进程同毫秒撞同一目录 → 同一 `terrain3d.db` WAL 互锁；退出时又都 `rmSync` 同一目录 ⇒ **并行互删**） | `mkdtempSync(path.join(os.tmpdir(),'tunnel-'))`（原子创建唯一目录）；12 路并发复测 **12/12** |
| `tools/test_climb.mjs` | 同上（`climb-test-` / `climb-plain-` / `water-path-` × `Date.now()`，3 处） | 第二次 3 路并发验收时它红了：输出停在 `=== 2) 规划：竖直藤蔓柱 ===` 后**直接死掉**（同一个 sqlite 锁机制） | 3 处全改 `mkdtempSync`；与 terrain3d/tunnel 一起 **18 路并发复测 18/18** |
| `tools/test_terrain3d.mjs` | 同上（`t3d-test-<Date.now()>`） | 同一族，未单独红过但机制相同（都在离线集合里，随时会撞） | `mkdtempSync` |
| `tools/test_tunnel.mjs` | 同上（`submerged-<Date.now()>`，动态 import 一段） | 同一族 | `mkdtempSync` |
| `tools/exec_landing_unit.mjs` | `landing-blocker-${Date.now()}` 单文件名，`writeFileSync` 后 `rmSync` | 同毫秒两路会互相删掉对方正在用的夹具 | 文件名加 `process.pid` + 随机后缀 |
| `tools/control_plane_guard_unit.mjs` | B5：`setTimeout(emit error,0)` + 固定 `sleep(20)` 后断言 `running===false` | 与 ⑩-③ 同族（拿固定墙钟当"事件必然已发生"），只是余量大 | 换成有界轮询（≤3s）等事实，断言本身不变 |
| `tools/warehouse_build_unit.mjs`、`tools/skills_atom_parity_unit.mjs`、`tools/skills_fakesuccess_unit.mjs`、`tools/opts_cancel_unit.mjs` | **直接写仓库内 `bots/`**（不设 `MC_BOTS_ROOT`） | 跑一遍 `unit_all` 后 `find bots -newermt @<开始>` 命中 `bots/unit_warehouse/memory/{sites,storage}.json`、`bots/unit_atom_parity/memory/hazards.json`、`bots/unit_fakesuccess/memory/hazards.json`、`bots/optsprobe/last_profile.json` ⇒ 两路并发会互相覆盖/互删地标 | 各加一段隔离块：`MC_BOTS_ROOT = mkdtempSync(...)`，`process.on('exit')` 清理 |

隔离修复后复测：跑一遍 `unit_all` 期间写到仓库 `bots/` 的文件 **11 条 → 3 条**，剩下 3 条是
`bots/fixture/…/terrain3d.db-shm` `.db-wal`、`bots/probe/map-goto/terrain3d.db-shm`
—— sqlite 打开已有库时的 WAL 边文件（**只读测试的副产物，不是测试自己的数据**），不参与互删，登记为已知项。

### 7.2 已确认安全（用有界轮询/假时钟，不需要改）

| 文件 | 为什么安全 |
| --- | --- |
| `tools/wiring_board_events_unit.mjs` | 自带 `waitFor(pred,{timeoutMs,stepMs})` 有界轮询（注释里就写着"不假设 ack 返回时事件已写完"） |
| `tools/board_scheduler_unit.mjs` | 本轮已改成事件驱动（§3.2） |
| `tools/map_isolation_unit.mjs` | 先设 `MC_BOTS_ROOT` 再 **动态** `import`（最严格的顺序） |
| `tools/vault_unit.mjs` | 临时库名含 `process.pid` + 时间戳，天然不撞 |
| `tools/runtime_survival_unit.mjs` | 用的是 `setTimeout(r, 0)`（让出微任务），不做时间性断言 |

### 7.3 登记为已知风险（本轮不改，理由写清）

| 文件 | 风险 | 为什么不改 |
| --- | --- | --- |
| `tools/board_stop_unit.mjs:186` | `await tickP` 后再 `sleep(120)`，断言"身体最多再走 ≤2 步"（容差式负向断言） | 风险方向是**假绿**（不是假红）：机器慢时"没再走"更容易成立。要去掉这个假绿风险得改成"用身体调用记录的事件驱动判定"，属于该测试自己的结构改造，超出本轮范围；且本轮 3 路并发 + 单跑均未见过它抖动 |
| `tools/opts_cancel_unit.mjs:140` | `fast = ms2 < FULL_MS-100`（取消必须在 200ms 内返回，而"跑满"是 300ms） | 断言的是**真属性**（取消要快），余量 4×（50ms 处 abort，判据 200ms）。理论上重载下可能假红，但没有更稳的写法（它测的就是"早于跑满"），登记观察 |
| `tools/test_jungle_final.mjs` / `tools/test_pickup_complete.mjs` / `tools/test_collect_s2.mjs` | `await sleep(400/600/800)` 后立刻断言世界状态 | 这三个是**真机**脚本（需要跑着的测试服），不在 `unit_all` 的离线集合里；真机上本来就无法保证时序确定，属于该类测试的固有性质 |

---

## 8. 共享状态隔离（`MC_BOTS_ROOT`）核查结论

- `bot_paths_core.botsRootOf()` 的实现是**调用时**读 `process.env.MC_BOTS_ROOT`（不是模块加载时），
  所以在测试里"import 之后、任何调用之前"设 env 是有效的。
- `tools/` 里所有 `*_unit.mjs` 中**会写 `bots/`** 的：本轮逐个核对过
  `MC_BOTS_ROOT` 覆盖率（18 个脚本出现过 `bots/` 字样，其中 17 个会写盘、1 个只做静态检查）：
  17 个会写的原先有 4 个**没设**（§7.1 已补），其余早已设好；
  `map_isolation_unit` 是唯一用"先设 env 再动态 import"的最严写法；
  `dockerignore_coverage_unit` 只是把 `bots/` 当**字符串**比对 `.dockerignore`，不写盘（env=0 无风险）。
- 剩余写入仓库 `bots/` 的只有 sqlite 的 `-shm/-wal` 边文件（见 §7.1 末），不涉及测试自有数据。

---

## 9. 改动清单

| 文件 | 改动 | 性质 |
| --- | --- | --- |
| `src/agent/library/board_scheduler.js` | `_runJob` 的 `finally` 里补一次幂等 `_releaseOnStop`（+23/−4，含长注释） | **产品缺陷修复**（§4 有证明） |
| `tools/board_scheduler_unit.mjs` | `runSlowScene` 改事件驱动 + `countTimerTicks` 参照定时器；`⑩-①/③` 断言加两条防假绿条件；`⑩-①/③` 跑单 `stepMs:150` | 测试稳健性 + 断言强度 |
| `tools/path3d_tunnel_unit.mjs` | `Date.now()` 目录 → `mkdtempSync` | 共享状态隔离（真缺陷） |
| `tools/exec_landing_unit.mjs` | 夹具名加 pid + 随机后缀 | 共享状态隔离 |
| `tools/control_plane_guard_unit.mjs` | B5 固定 20ms → 有界轮询 | 同类时序风险 |
| `tools/warehouse_build_unit.mjs` / `skills_atom_parity_unit.mjs` / `skills_fakesuccess_unit.mjs` / `opts_cancel_unit.mjs` | 各加 `MC_BOTS_ROOT` 临时隔离块（+ 清理） | 共享状态隔离 |

**没动**：`scripts/**`、`web/**`、`package*.json`；没有任何 `git add/commit/checkout/stash`；
`tools/lint_ratchet.mjs` 与基线（t3 的产物）未改。

复现/变异脚手架都在 `tmp/`（已 gitignore）：`late_hb_hook.mjs`、`starve_hook.mjs`、`repro_parallel.mjs`、
`scan_timing2.mjs`、`mutate_t6.mjs`、以及几个 `patch_*.mjs`。

---

## 10. 给下一轮的交接

1. 跑 `unit_all` 请优先**并发跑**（2~3 路）当验收 —— 它现在能稳定 165/165，而且这是唯一能压出
   "共享状态/时序"类缺陷的方式。
2. 新写测试的三条硬规矩（本轮踩到的都是这三条的变体）：
   - **不要用固定 `sleep` 当断言窗口**：用 `waitUntil(pred, 上界)`；负向断言再加一个**参照定时器**证明窗口有效；
   - **临时目录用 `mkdtempSync`**，不要 `Date.now()`（同毫秒必撞）；
   - **会写 `bots/` 的测试必须设 `MC_BOTS_ROOT`** 到临时目录（`botsRootOf()` 是调用时读，import 后设也有效）。
3. 若将来有人把 `_releaseOnStop` 从 `finally` 里挪走，`⑩-①` 会立刻变红（M1 已证），别把它当成"又抖了"。

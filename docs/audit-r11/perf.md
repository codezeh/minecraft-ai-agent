# R11 性能隐患行级扫描（事件循环 / 同步 IO / 无界增长 / 泄漏）

- 审计对象：`E:\我的世界ai`（mindcraft/src、scripts、web/src）
- 审计方式：只读静态审计 + 关键路径人工核对行号；**未修改任何源码**
- 产出：本文件 `docs/audit-r11/perf.md`（唯一写入物）
- 核对口径：每条 `file:line` 均已用行号读取确认过；证据为原文摘录
- 说明：本仓经历过 r4–r10 多轮加固，大量历史缺陷已在注释里标注"已修"。本报告**只列当前仍成立**的隐患，并在文末列出"核对后判定为已加固/不成立"的项，便于判断覆盖面。

---

## 判定口径（本报告的"量级估计"怎么算）

| 记法 | 含义 |
| --- | --- |
| 每 tick 一次 | 心跳 300ms 一拍（`heartbeat_loop.js:20`）或调度器 3s 一拍（`agent.js:68`） |
| 每秒 N 次 | 面板 1 Hz 状态轮询（`mindserver.js:3245,3306`） |
| O(r³) | 半径 r 的三维球扫描：`(2r+1)³` 量级方块读 |
| 主线程阻塞 | 同步 API 占用事件循环，期间 socket.io 心跳/其它 tick 全部停摆 |

现有可复用的观测设施（不用新加埋点也能测）：

- `mindcraft/src/utils/loop_lag.js` — 500ms 采样，`loopLagStats().windowMaxMs` 是**最近 60 秒**峰值（已在滑窗内，可直接引用）；>2000ms 会打 `[loop-lag]` 警告。
- `mindcraft/src/agent/library/trace_bus.js` — 环形 400 条，`since(seq)` 增量取；`walkTo` 的 `scan3d`/`plan-fail` 事件都进这里。
- `onEvent({type:'scan3d', cells, ms, chunks})` — 扫描耗时是**现有返回值**，不用改代码就能看到。

---

## PERF-01 `get-terrain` 全库装载 + 两次遍历 + base64 放大（面板"加载地形"）

- **严重度：高**
- **位置**：`mindcraft/src/agent/mindserver_proxy.js:194-256`（关键行：`205` boxSurfaces、`210-222` 两次全量遍历、`231-235` LOD 过滤、`237-244` 定长数组、`246` readFails、`254-255` base64）

**证据摘录**

```js
// mindserver_proxy.js:194-205
if (mode === 'full') {
    // 全库：范围给足，SQLite 走 (x,z,y) 主键范围扫描
    x0 = -30000; z0 = -30000; x1 = 30000; z1 = 30000;
} ...
const rows = boxSurfaces(mapDir, x0, z0, x1, z1, -64, 320);
```

```js
// mindserver_proxy.js:246
const fm = readFails(mapDir, { ttlMs: Infinity }) || new Map();
// mindserver_proxy.js:254-255
pos: Buffer.from(pos.buffer, pos.byteOffset, pos.byteLength).toString('base64'),
types: Buffer.from(types.buffer, types.byteOffset, types.byteLength).toString('base64'),
```

**性能影响与量级**

1. `boxSurfaces` 把整张 `surf` 表的命中行**全部物化成 JS 对象数组**（`terrain3d.js:545-552` → `stmts(db).box.all(...)`）。`mode='full'` 的 bbox 是 ±30000 × ±30000 × y∈[-64,320]，等于**全表**。
2. 拿到 `rows` 后**遍历两次**：先算 bbox（`210-217`），再按 LOD 过滤 `keep`（`231-235`），第三次再填 typed array（`237-244`）。同一个数组走三遍。
3. 内存放大：每行 `{x,y,z,t}` 对象按 ~80–120 B 估算，**10 万行 ≈ 10 MB，100 万行 ≈ 100 MB+**；随后 `pos`/`types` 再各占一份（int32 时 `n*3*4` B），`base64` 再 ×1.33 ⇒ **峰值约为原始行数据的 3–4 倍**。
4. 这一整段跑在 **agent 进程的主线程**（`mindserver_proxy` 就在 agent 里），期间心跳 tick、`modes.update`、socket.io 心跳全部停摆 ⇒ 面板点一次「加载」就可能触发一次断线重连。半径模式下 `radius` 上限 256 ⇒ `513² ≈ 26 万`列，同样可达数百 MB 行数。

**修复建议**

- 服务端**直接产出定长数组**：用 `db.prepare(...).iterate()`（或分页 `LIMIT/OFFSET`）边读边写 `Int32Array`，不再物化 `rows` 对象数组；bbox 用 SQL 的 `MIN/MAX` 一次算出（`SELECT MIN(x),MAX(x),MIN(y),MAX(y),MIN(z),MAX(z) FROM surf WHERE ...`），遍历次数从 3 降到 1。
- `mode='full'` 加**硬上限 + 分块**：按 `(chunkX,chunkZ)` 分页返回，或强制 `lod` 下采样后再传；超过 N 行直接拒绝并要求缩小范围（参照 `scanSphere` 的 `SCAN_MAX_RADIUS` 兜底思路）。
- 传二进制 `ArrayBuffer` 而不是 base64（socket.io 原生支持 `Buffer`），省掉 1.33 倍与一次全串拷贝。
- `readFails(ttlMs: Infinity)` 改成 `ttlMs` 有限值（配合 PERF-05 的定期 prune），否则这段本身就是 O(全表 fails)。
- 把这条重活挪出主线程（`worker_threads`）或至少分片到多个 `setImmediate`，允许心跳插进来。

**验证方式**

- 面板点「加载」时同时读 `loopLagStats().windowMaxMs`（应出现 >1000ms 尖峰）。
- 回调里已有 `ms` 字段：直接对比 `ms` 与 `rows.length`，并按 `process.memoryUsage().heapUsed` 前后差测峰值。
- `db.prepare('SELECT COUNT(*) FROM surf').get()` 与 `ms` 对照，确认耗时随全表行数线性增长。

---

## PERF-02 `walkTo` 每轮同步执行 O(r³) 球扫描 + 8 万节点 A*（移动主路径堵死事件循环）

- **严重度：高**
- **位置**：`mindcraft/src/agent/library/executor.js:42`（SCAN_R）、`:63`（LOOK_AHEAD）、`:900`（轮循环）、`:1018`（首扫）、`:1058-1060`（plan3D）、`:1077`（失败重扫）；实现 `mindcraft/src/agent/library/terrain3d.js:346-410`

**证据摘录**

```js
// executor.js:42,63,65
const SCAN_R = 36;
const LOOK_AHEAD = 16;
const MAX_ROUNDS = 120;
```

```js
// executor.js:1018
s = scanSphere(bot, mapDir,
    { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }, SCAN_R);
```

```js
// terrain3d.js:354-359（作者自己也点了这一点）
// ★ 第13条：入口硬夹到 ≤32。扫球是**同步阻塞**的：r=64 时约 110 万次 blockAt
// + 12868 次 DELETE，一次调用能把主线程按住好几秒（心跳一超时就断线）。
const SCAN_MAX_RADIUS = 32;
const r = Math.min(SCAN_MAX_RADIUS, Math.max(2, Math.floor(radius)));
```

**性能影响与量级**

- 单轮固定开销 = **同步球扫描** + **同步 A\***：
  - `scanSphere(r=32)`：圆内列数 ≈ `π·32² ≈ 3200` 列，每列最多 `2·32+1 = 65` 个 y ⇒ **约 20 万次 `bot.blockAt`**，外加每列的 `DELETE`+`INSERT`（作者注释给出的 r=64 参考值是 110 万次 blockAt / 12868 次 DELETE，r=32 约为其 1/8 ⇒ 百毫秒到秒级），全部在一个 `BEGIN/COMMIT` 同步事务里。
  - `plan3D(..., {maxNodes: 80000, margin: 24})`：A* 最多 8 万节点出堆，节点键是**字符串** `key(x,y,z)`，`seen`/`came` 两个 Map 各存最多 8 万个字符串（见 PERF-03）。
- 这些是**每 16 格移动就重复一次**的：走 100 格 ≈ 7 轮；每轮都阻塞主线程，期间 socket.io 心跳发不出去 ⇒ 正是 `loop_lag.js` 头部描述的 "ping timeout → 断连 → 重连超时 → 杀进程" 那条链的**最可能来源**。
- 附加不一致（逻辑/性能双向）：`SCAN_R = 36` 但 `scanSphere` 硬夹到 32 ⇒ 调用方以为扫了 36 格，实际 32 格；`plan3D` 的 `margin: 24` 又在 bbox 上补回来，两者口径不统一。
- 失败路径更重：`plan3D` 失败会**再扫一次**（`:1077`）再规划一次（`:1089-1093`）——最坏一轮 = 2×球扫描 + 2×A*。

**修复建议**

- 把扫描改成**增量/按 chunk 缓存**：只扫本轮新进入 `LOOK_AHEAD` 走廊的列（`walkTo` 已有 `lastPathKeys`，可按路径包围盒算差集），不要整球重扫。
- `scanSphere` 的写入合并成一个 `BEGIN/COMMIT` 是对的，但应改为 `stmts` 复用的批量 `INSERT`（现在每列都跑 `DELETE`），并对 `blockAt` 结果按 chunk 批量读（mineflayer 内部按 chunk 缓存，按列跳 y 会反复解引用）。
- 重活搬到 `worker_threads`（数据源是 SQLite 文件 + 世界快照，适合离线算），主线程只收结果；至少每 `N` 列 `await setImmediate()` 让出一次。
- 统一 `SCAN_R` 与 `SCAN_MAX_RADIUS`（要么都 32，要么放开上限并在调用方估算成本）。

**验证方式**

- 现成埋点：`onEvent({type:'scan3d', cells, ms, chunks})` → `trace_bus.since(seq)` 里按 `ms` 排序看单次扫描耗时；`plan-fail` 事件看重扫频率。
- 跑 100 格以上直线行走，采样 `loopLagStats().windowMaxMs`，预期出现 ≥500ms 尖峰，与 `scan3d.ms` 峰值重合。
- 对照实验：把 `SCAN_R` 临时调到 8（仅本地验证）看 `windowMaxMs` 是否跌到 <100ms，即可证因果。

---

## PERF-03 `plan3D` 每轮全量装载搜索包围盒的面集（字符串键 Map）+ readFails

- **严重度：高（与 PERF-02 同源，单列因为修法不同）**
- **位置**：`mindcraft/src/agent/library/path_3d.js:132-141`（bbox 计算与 `surf` 装载）、`:146`（readFails）、`:245-247`（A* 堆 open/seen/came）、`:255`（A* 主循环）

**证据摘录**

```js
// path_3d.js:132-141
const rows = boxSurfaces(baseDir, x0, z0, x1, z1, yLo, yHi);
const surf = new Map();
for (const r of rows) surf.set(key(r.x, r.y, r.z), r.t);
```

```js
// path_3d.js:146
let fails = new Map();
try { fails = readFails(baseDir); } catch { /* 读不到就不加价 */ }
```

```js
// path_3d.js:245-247
const seen = new Map();      // key -> 最小 g
const came = new Map();      // key -> {parent, action}
```

**性能影响与量级**

- bbox 是 `[min(sx,tx)-24, max+24] × [min(sz,tz)-24, max+24] × [min(sy,ty)-40, max+40]` ⇒ **与"到目标的距离"成正比**，而不是与"实际搜索范围"成正比：
  - 目标 100 格外：`148 × 148 × 80 ≈ 175 万`格查询域；
  - 目标 500 格外：`548 × 548 × 80 ≈ 2400 万`格查询域。

  查询返回的是**该盒内已存的全部 `surf` 行**（只受扫描历史限制，不受"够不够走"限制），于是**每轮**都要把这些行物化成对象、再逐条 `key()` 拼字符串塞进 Map。
- 字符串键代价：每个 `key(x,y,z)` 一次三段拼接 + Map 哈希；10 万面 ≈ 10 万个短字符串常驻（每轮重新生成、下轮丢弃）⇒ 显著 GC 压力与堆抖动。
- 叠加 A* 的 `seen`/`came`：最多 `maxNodes = 80000` 个字符串键，`came` 的 value 还是对象 ⇒ 单轮峰值又是一个 8 万级 Map。
- 本函数**每轮 `walkTo` 都调一次**（含失败重试再调一次），所以上述成本是"每 16 格 × 2"级别重复发生。
- `readFails(baseDir)` 每轮再来一次 SQLite 查询（默认 10 分钟 TTL，走 `idx_fail_last_at`，行数受 TTL 限，但仍是每轮一次同步查询）。

**修复建议**

- **缓存 `surf` 面集**：按 `(chunkX,chunkZ)` 分块缓存到 `Map<chunkKey, Map<cellKey, type>>`，`walkTo` 复用；扫描只失效被写过的 chunk（`scanSphere` 已知 `touched` 集合，可顺手回调失效）。
- 键改成**整数打包**（位运算单 number 键），消掉每轮 10 万级的字符串分配（这一步单独就能砍掉相当比例的耗时与 GC）。
- 搜索空间改成**从起点按需扩张**（iterative widening / 只装 `margin` 内且可达的层），不要一次性装"起点到终点的整条对角线盒"。
- `readFails` 结果按 `mapDir` + 时间粒度缓存（例如 3s 内复用），不要每轮打库。

**验证方式**

- 在 `plan3D` 返回前记 `rows.length` / `surf.size` / `nodes` 与耗时（字段已有 `nodes`），对比"目标 50 格 vs 目标 500 格"两组的 `rows.length` —— 若随距离平方增长即证实。
- `process.memoryUsage().heapUsed` 在长距离 `walkTo` 期间的变化曲线；配合 `--trace-gc` 看每轮一次大对象晋升。

---

## PERF-04 执行层"每一步"两次同步 SQLite 查询（落点判据 + 坠落反射）

- **严重度：中**
- **位置**：`mindcraft/src/agent/library/executor.js:440`（`columnSurfaces`）；同流程内后续 `fallRisk` 走 `mindcraft/src/agent/library/query_safe.js:235`（`columnSurfaces`）

**证据摘录**

```js
// executor.js:439-441
if (mapDir) {
    try {
        const col = columnSurfaces(mapDir, Math.floor(step.x), Math.floor(step.z));
        const landing = col.find(c => c.y === Math.floor(step.y));
```

```js
// query_safe.js:235
surfaces = columnSurfaces(mapDir, x, z);
```

**性能影响与量级**

- `execStep` 是**一步一格**的粒度（走/跳/下/游都过它）。每一格：① 落点列查询（`columnSurfaces`）+ `find`；② `fallRisk` 里再次列查询并向下扫。
- 量级：一次 100 格的 `walkTo` ≈ **200 次同步 SQLite 查询**；`collectBlocks`/`mine` 这类上千步动作 ⇒ 数千次。虽然每次是主键范围查询（快），但**同步 + 每步固定开销**在 300ms 心跳预算里是实打实的挤占，且 `find(c => c.y === ...)` 又是一次线性扫。
- 与 PERF-02/03 叠加时，同一轮里"球扫描 + 列查询 × 步数 + A*"共同决定心跳能否按时发出。

**修复建议**

- 把"当前 chunk / 当前列"的面集在**执行上下文里缓存一次**（`walkTo` 本来就有 `mapDir` 与当前位置，可复用 PERF-03 引入的分块缓存），步进过程中查询内存而不是打库。
- `fallRisk` 与落点检查合并成**一次**列查询（当前两次取同一列）。
- `find(c => c.y === y)` 换成 `Map<y, t>` 或二分（列已按 y 排序的话）。

**验证方式**

- 在 `execStep` 首尾打点计时，统计单步 P50/P95；对比 100 步累计耗时。
- `db.prepare('SELECT COUNT(*) FROM surf').get()` 不变的前提下，观察 `walkTo` 总耗时中"步查询"占比（用 `scan3d.ms` 反推剩余部分）。

---

## PERF-05 `fail` 表无界增长 + `pruneFails` 是死代码 + 全表读（ttlMs: Infinity）

- **严重度：中**
- **位置**：`mindcraft/src/agent/library/terrain3d.js:711`（`pruneFails` 定义，**全仓无调用者**）、`:627-630`（`recordFail` upsert）、`:641-652`（`readFails`）、`:233-241`（SQL 语句）；触发点 `mindcraft/src/agent/mindserver_proxy.js:246`

**证据摘录**

```js
// terrain3d.js:627-630
export function recordFail(baseDir, x, y, z, opts = {}) {
    const db = dbFor(baseDir);
    stmts(db).failIns.run(Math.floor(x), Math.floor(z), Math.floor(y), opts.now ?? Date.now());
}
// terrain3d.js:233-234
failIns: db.prepare(`INSERT INTO fail (x, z, y, hits, last_at) VALUES (?, ?, ?, 1, ?)
    ON CONFLICT(x, z, y) DO UPDATE SET hits = hits + 1, last_at = excluded.last_at`),
```

```js
// terrain3d.js:711（注释自己写了"定期删一次"，但没有任何调用者）
export function pruneFails(baseDir, opts = {}) {
```

```js
// mindserver_proxy.js:246
const fm = readFails(mapDir, { ttlMs: Infinity }) || new Map();
```

**性能影响与量级**

- `recordFail` 是 **upsert 累加**：行数只增（同一格 hits+1），`walkTo` 的振荡处理还会**一次连记 3 条**（`executor.js:940-942`）。写入频率与"规划失败次数"成正比。
- `pruneFails` 存在但**全仓无人调用**（已 `grep -rn "pruneFails"` 确认只有定义处）⇒ `fail` 表**永不清理**，随运行时长单调增长；`terrain3d.db` 文件随之膨胀，备份（PERF-11）也要为此多搬。
- `readFails(ttlMs: Infinity)` 每次面板地图请求都把**全表**读进内存并拼成 `Map<"x,y,z", hits>`（字符串键 + split），再线性扫到 3000 个为止 —— 面板每刷新一次地图就 O(全表) 一次。
- 规划侧 `readFails()` 虽有 10 分钟 TTL 过滤（走索引），但表越大，索引扫描 + 命中行物化成本越高。

**修复建议**

- 在进程启动/定时任务里**真正调用** `pruneFails`（例如每 5 分钟一次，TTL 10 分钟），或复用 `board_server.js:1422` 那种 `setInterval` + `stop()` 清理器的模式（注意该定时器要 `unref`，别阻止退出）。
- `mindserver_proxy` 的 `ttlMs: Infinity` 改为有限值，或改成 SQL 端 `WHERE last_at >= ?` + `LIMIT 3000` 直接取（不要先全表再截断）。
- 给 `fail` 加**行数上限**（超过 N 行按 `last_at` 淘汰），避免任何单点忘记 prune 又回到无界。

**验证方式**

- `SELECT COUNT(*) FROM fail` 与 `SELECT COUNT(*) FROM fail WHERE last_at >= now-600000` 随时间对比：前者单调涨即为证据。
- 面板连续刷 10 次地图，记录每次 `get-terrain` 的 `ms` 与 `COUNT(*)` 的相关性。
- 直接调 `pruneFails(dir)` 后再测 `readFails` 耗时，前后对比。

---

## PERF-06 地形页 rAF 常驻 60fps：`visibilitychange` 监听从未注册（"后台停 rAF"是死代码）

- **严重度：中**
- **位置**：`web/src/components/TerrainCanvas.vue:271-284`（`loop`/`onVisibility`）、`:292`（onMounted）、`:352-353`（onBeforeUnmount）

**证据摘录**

```js
// TerrainCanvas.vue:269-280
// W13：窗口在后台/最小化时停 rAF，避免常驻 60fps 白烧 GPU。
let visible = true
function loop() {
  if (!visible) { raf = 0; return }
  raf = requestAnimationFrame(loop)
  controls?.update()
  if (renderer && scene && camera) renderer.render(scene, camera)
}
function onVisibility() {
  visible = document.visibilityState !== 'hidden'
  if (visible && !raf) raf = requestAnimationFrame(loop)
}
```

```js
// TerrainCanvas.vue:352-353（只有 remove，没有对应 add）
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisibility)
```

**性能影响与量级**

- 全文件搜 `addEventListener` **只出现在这一处 remove**（`grep -n "addEventListener\|visibilitychange"` 仅命中 `:353`）⇒ `onVisibility` **永远不会被调用**，`visible` 恒为 `true` ⇒ `loop()` 永不退出。
- 后果：只要地形页开着，就**无条件 60fps** 渲染（`renderer.render` + `controls.update`），与"场景是否有变化"无关：
  - 前台静止观察：60 次/秒 draw call，GPU 常驻占用，笔记本功耗/发热显著上升；
  - **切到后台标签页/最小化：照旧跑**（浏览器会把 hidden 页 rAF 节流，但不会归零），W13 想解决的问题完全没生效。
- 量级：按典型集显 3W–8W 增量估算，长时间挂着地形页即持续耗电；同时 `controls.update()` 每帧执行（`enableDamping` 会迭代），在低端机上挤压同页其它交互。

**修复建议**

- 补上 `document.addEventListener('visibilitychange', onVisibility)`（onMounted 里，`sizeToHost` 附近）；或改成 add/remove 成对出现的写法，避免下次再漏。
- 更进一步：改成**脏标记按需渲染**——只有 `controls` 变化（`controls.addEventListener('change', requestRender)`）、`props.data/marker` 变化、窗口尺寸变化时才渲染一帧；静止时就停 rAF。这一项能同时消掉"前台静止 60fps"。

**验证方式**

- DevTools → Performance 录 10s，看 `requestAnimationFrame` 帧数与 `renderer.info.render.frame` 增长；切换标签页后若仍在涨即证实。
- 控制台 `document.visibilityState` 切到 `'hidden'` 后在 `loop()` 里计数，观察是否仍被调用。
- 修复后对照：静止 10s 的 `renderer.info.render.frame` 增量应≈0。

---

## PERF-07 心跳循环无退出条件：停止/断线后仍每 300ms 空转并刷日志

- **严重度：中**
- **位置**：`mindcraft/src/agent/agent.js:1150-1153`（启动点，未传 `shouldStop`）、`mindcraft/src/agent/library/heartbeat_loop.js:35-71`

**证据摘录**

```js
// agent.js:1150-1153
setTimeout(() => {
    runHeartbeatLoop({ update: (deltaMs) => this.update(deltaMs) })
        // 只有"update 没传进去"这种编程错误才会走到这里（循环内部已自兜）
        .catch((e) => console.error('[心跳] 循环意外结束（本该不可能）：', e));
}, HEARTBEAT_INTERVAL_MS);
```

```js
// heartbeat_loop.js:49-61
while (iterations < maxIterations && !shouldStop()) {
    ...
    } catch (e) {
        try {
            warn(`[心跳] update() 抛异常，本轮已隔离、循环继续：${String(e?.message ?? e)}`);
        } catch { /* 告警本身失败也不许弄垮心跳 */ }
    }
```

**性能影响与量级**

- `runHeartbeatLoop` 支持 `shouldStop` 与 `maxIterations`（`:30-32` 注释写明"生产不传 = 永不主动停"），生产调用**两个都不传** ⇒ 循环**只能由进程退出终止**。
- 一旦 `bot` 进入不可用状态（断线、`bot.entity` 为空、动作被打断后 `bot.quit()` 但进程未退），`update()` 每拍抛错，被 `catch` 吞掉后**只打一行日志然后继续** ⇒ 稳定 **3.3 行/秒 ≈ 1.2 万行/小时** 的日志刷屏（写 stdout + 面板 `bot-output` 环形缓冲），并持续占用 300ms 定时器。
- 该循环也不 `unref`，是"进程退不掉"的隐性持有者之一（与 `board_client._call` 刻意不 unref 的请求类定时器不同，这是后台循环）。
- 注意：`modes.update()` 失败通常连带 PERF-02 的扫描，所以断线后的"空转"可能不是纯空转，而是**反复失败重试**。

**修复建议**

- 传入 `shouldStop: () => this.isStopped?.() || !this.bot?.entity || this._shuttingDown`，在 `cleanKill()`/`requestInterrupt()` 的终态路径里置位。
- 连续失败计数（例如 30 拍全失败）后**主动降频或退出**，而不是无限 300ms 重试；`warn` 加上去重/限流（同一错误消息 N 拍只打一次）。
- 若确实希望"永不停止"，至少在日志侧限流，避免刷爆磁盘（日志文件也会被备份脚本一起搬，见 PERF-11）。

**验证方式**

- 断开 bot 连接（或让 `bot.entity` 变 null）后 `tail -f` 日志，测每分钟行数；预期修复前 ≈200 行/分。
- `process._getActiveHandles()` 里看是否长期有一个 Timeout 指向 `heartbeat_loop`。

---

## PERF-08 `memory.json` 每条消息/每条命令一次全量同步序列化 + 落盘

- **严重度：中**
- **位置**：`mindcraft/src/agent/history.js:344-400`（`save()`，`380` 为写盘）、`:424-427`（`capSize` + `byteLen`）、调用点 `mindcraft/src/agent/agent.js:790`、`:929`、`:1236`

**证据摘录**

```js
// history.js:380
writeFileSync(tmp_fp, JSON.stringify(this.capSize(data), null, 2));
renameSync(tmp_fp, this.memory_fp);   // 同分区 rename 原子替换
```

```js
// history.js:424-427
capSize(data) {
    const LIMIT = 20 * 1024;
    /** 与落盘同一口径：UTF-8 字节数。 */
    const byteLen = (obj) => Buffer.byteLength(JSON.stringify(obj, null, 2), 'utf8');
```

```js
// agent.js:789-791（每条消息一次）
await this.history.add(source, message);
this.saveMemoryQuietly();
// agent.js:929（每条命令循环迭代一次）
this.saveMemoryQuietly();
```

**性能影响与量级**

- `capSize` 内部会**多次**调用 `byteLen`，每次都是 `JSON.stringify(整个 data, null, 2)`：
  - 至少 1 次用于 `if (byteLen(out) <= LIMIT) return out`；
  - 超限时还有 `baseOver` 的又一次 `byteLen`，以及收尾复核。
- 然后 `save()` 再 `JSON.stringify(this.capSize(data), null, 2)` **完整序列化第二遍**，写临时文件、`rename`。即**每条消息 ≈ 2–4 次 20KB 级全量序列化 + 1 次同步写盘 + 1 次 rename**。
- 触发频率是"每条聊天消息 + 每条命令迭代"，不是低频：对话密集时可达 **1 msg/s**，即每秒 20KB 同步写（Windows 上 `rename` 还是元数据操作，杀软/索引会放大延迟）。这些都在**主线程同步**执行。
- `indent = 2` 让序列化成本与产物体积都接近翻倍（20KB 上限是按缩进后的字节算的，所以可存内容上限也随之变小）。

**修复建议**

- `save()` 里只序列化**一次**：`const json = JSON.stringify(capSize(data), null, 2)`（`capSize` 返回对象后直接量 `Buffer.byteLength(json)` 复核），把 `capSize` 内部的 `byteLen` 换成**按字段预算增量估算**或复用同一份字符串。
- 落盘去抖：`saveMemoryQuietly` 已是 fire-and-forget 语义，可加 500ms～1s 合并窗口（与 `web/src/stores/agents.ts:127` 的 `persistTimer` 同款模式），只写最后一次；`cleanKill()` 路径保持**同步立即写**（那里依赖"exit 前写完"的语义）。
- 去掉 `indent = 2`（改紧凑 JSON）可同时降低 CPU 与体积；人读需求交给面板/格式化命令。

**验证方式**

- 在 `save()` 首尾打点，统计 P50/P95 与每分钟调用次数；与 `loopLagStats().windowMaxMs` 对齐看尖峰。
- 对比改前后 `bots/<name>/memory.json` 的字节数与 `JSON.stringify` 调用次数（可临时包装计数）。

---

## PERF-09 `board_client._dirty` 只写不读不清 ⇒ 进程内无界增长

- **严重度：中低**
- **位置**：`mindcraft/src/agent/library/board_client.js:207-213`

**证据摘录**

```js
// board_client.js:207-213
_onChanged(payload) {
    const id = payload?.id;
    if (id == null) { this.refresh(); return; }
    // 推送只带 id/state/priority，字段不全 → 标脏，等下次 list/get 再拉
    this._dirty = this._dirty ?? new Set();
    this._dirty.add(id);
```

**性能影响与量级**

- 全文件搜索 `_dirty` 仅命中 `:211`、`:212` 两处 —— **没有任何读取点**（"等下次 list/get 再拉"的消费侧从未实现），也没有 `clear()`/`delete()`。
- 于是每收到一次 `board:changed` 推送就 `add` 一个 job id，**永不释放**：Set 随"历史上出现过的不同 job id 数"单调增长。
- 量级：单条 job id 字符串 + Set 槽位约 100 B 级；长时间运行 + 高频派单（本仓是任务板驱动的多 bot 协作）下，几万条 job ⇒ 数 MB 常驻；更重要的是它是一处**语义死代码**，容易让后来者以为有"脏标记刷新"机制而依赖它。
- 同时 `_byId`（`:99`）保留所有已知 job 的镜像，终态 job 是否淘汰取决于 `refresh()` 的实现（建议一并确认）。

**修复建议**

- 二选一：**实现**消费侧（`list()`/`getAsync()` 时对 `this._dirty` 逐 id 拉取后 `delete`，并在 `refresh()` 里 `clear()`），或**删掉**这个字段（推送已就地更新 `_byId`，够控制层判状态）。
- 顺带给 `_stoppedJobs`（`:128`）加数量上限或按"单已不在镜像里"回收；`_attempts`（`:107`）已有 delete 路径（`:537`、`:602`），保持即可。

**验证方式**

- 调试打印 `boardClient._dirty.size` 随长时间运行的曲线（预期只增）；修复后应在消费点归零。
- `process.memoryUsage().heapUsed` 长跑（数小时 + 持续派单）观察斜率。

---

## PERF-10 `bot.output` 无界字符串累加（长动作期间 O(n²)）

- **严重度：中低**
- **位置**：`mindcraft/src/agent/library/outcome.js:18-20`（唯一日志实现）、消费/截断在 `mindcraft/src/agent/action_manager.js:519-534`

**证据摘录**

```js
// outcome.js:18-20
export function logLine(bot, message) {
    if (typeof bot.output !== 'string') bot.output = '';
    bot.output += (message === undefined ? '' : String(message)) + '\n';
}
```

```js
// action_manager.js:521-534（只在**读的时候**截断到 1500）
let output = bot.output;
const MAX_OUT = 1500;
if (output.length > MAX_OUT) { ... }
...
bot.output = '';
```

**性能影响与量级**

- `+=` 在 V8 上虽是 rope/cons-string，但每次拼接都会新建节点，且下游 `getBotOutputSummary` 会整串 `substring` 两次（`substring(0, 750)` + `substring(len-750)`），读时还要复制。真正的问题是**写入侧没有上限**：`MAX_OUT` 只在读时生效，长动作（例如 `collectBlocks` 跑 10 分钟、每步都 `logLine`）期间 `bot.output` 可以长到几十万字符。
- 量级：假设一次长动作打 5000 行 × 80 字符 = 400 KB，累计拼接成本按 `Σ length` 计约 **O(n²)/2 ≈ 数百 MB 级字节搬运**（rope 会缓解常数，但仍明显），且每次 `logLine` 都在主线程。
- 叠加效应：`action_manager.js:521` 读的瞬间还要对 400KB 串做两次 `substring`。

**修复建议**

- 给 `logLine` 一个**固定上限**（例如 64 KB）：超过就保留"头 1/4 + 尾 3/4"（与 `MAX_OUT` 的截断语义一致），或改成 `string[]` 缓冲 + 读时 `join/slice`，避免整串复制。
- 若保留字符串，至少在 `logLine` 里判 `if (bot.output.length > HARD_CAP) bot.output = tailOnly(...)`，把上限放在**写入侧**（唯一入口，正好是 `outcome.js`）。
- `action_manager.js:521-531` 的"跳过中间"截断保留，作为第二道。

**验证方式**

- 长动作期间采样 `bot.output.length`（面板/调试打印），观察是否突破 100 KB 仍不截断。
- 用 `--prof` 或 `performance.mark` 在 `logLine` 与 `getBotOutputSummary` 上打点，看长动作后段单次 `logLine` 耗时是否随长度上升（单次 O(n) ⇒ 累计 O(n²)）。

---

## PERF-11 备份/校验脚本：全量哈希 + 全量压缩，同一份数据被读 3 遍

- **严重度：中低（运维路径，非在线路径）**
- **位置**：`scripts/backup-world.ps1:923`、`:1006`；`scripts/verify-world-backup.ps1:267`、`:447`

**证据摘录**

```powershell
# backup-world.ps1:923
sha256 = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash
# backup-world.ps1:1006
ForEach-Object { [ordered]@{ name = $_.Name; bytes = $_.Length; sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash } }
```

```powershell
# verify-world-backup.ps1:267
$h = (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash
# verify-world-backup.ps1:447
$h2 = (Get-FileHash -LiteralPath $dbCopy -Algorithm SHA256).Hash
```

**性能影响与量级**

- 一次完整备份/校验链里，同一份字节被反复全量读：
  1. `Compress-Archive` 压缩 world / plugins / bots / logs（**单线程**，GB 级存档 = 分钟级 CPU）；
  2. `:1006` 对**包内每个条目**算 SHA256（再读一遍全部数据）；
  3. `:923` 对最终 zip 再算一次 SHA256（又一遍）；
  4. `verify-world-backup.ps1:267` 校验时**又对每个文件**算 SHA256，`:447` 对 DB 副本再算一次。
- 合计约 **3–4 遍全量 I/O + 2 次 SHA256 计算**。一个 5 GB 的 world：压缩 + 3 次哈希，在机械盘/网络盘上可达**十几分钟**；期间 `Compress-Archive` 还占用单核 100%。
- 另一处成本来源：脚本头部说明"活跃 SQLite 用 `VACUUM INTO` 落一致副本"，这是正确做法，但意味着 `board.sqlite` 会**再多一份全量副本**参与哈希/压缩（可接受，仅需知道量级）。
- 与 PERF-05 联动：`terrain3d.db` 里 `fail` 表无界增长会让 `bots.zip` 随运行时长变大，备份/校验时间随之线性上升。

**修复建议**

- 哈希"算一次、用两处"：压缩前对源文件算哈希并写进 manifest（`:1006` 现在是**压缩后**再读 zip 条目算的），manifest 里直接复用；zip 级整体哈希保留一次即可（`:923`）。
- 校验侧（`verify-world-backup.ps1:267`）默认改**抽样/按 manifest 比对大小+mtime**，`-Deep` 时才全量哈希；`:447` 的 DB 副本哈希同理。
- 压缩改用可并行工具（`tar.exe` 已随 Win10+ 提供 `tar -a -c -f`）或 world/bots/logs 分卷并行，避免单线程独占。
- 结合 PERF-05 的 `pruneFails`，控制 `terrain3d.db` 体积，直接缩短备份时长。

**验证方式**

- `Measure-Command { ./scripts/backup-world.ps1 -OutDir tmp/bench }` 与 `Measure-Command { ./scripts/verify-world-backup.ps1 ... }`，对比改动前后。
- `Get-ChildItem` 统计 `backups/world-*/` 体积与包内条目数，确认哈希次数与数据量关系。

---

## PERF-12 前端多路 1 Hz 本地时钟 + 500 行列表无虚拟滚动

- **严重度：低**
- **位置**：`web/src/stores/agents.ts:300`、`web/src/stores/world.ts:470`、`web/src/components/IdentityPanel.vue:287`、`web/src/components/ChatStream.vue:116`

**证据摘录**

```ts
// agents.ts:299-300
// #63：1 Hz 心跳，驱动"数据已过期 Ns"（只是本地时钟，不碰服务端）
setInterval(() => { store.now = Date.now() }, 1000)
```

```ts
// world.ts:470
clockTimer = setInterval(() => { clock.now = Date.now() }, 1000)
```

```vue
<!-- ChatStream.vue:116 -->
v-for="m in store.chat"
```

**性能影响与量级**

- **三路独立的 1 Hz 定时器**（`agents.ts` 的 `store.now`、`world.ts` 的 `clock.now`、`IdentityPanel` 的 `now`）各自改一个响应式字段 ⇒ 每秒触发**三次**依赖它们的组件重渲染（`dataFreshness`、参与 `store.now` 的 computed、新鲜度标签）。三者完全可以用**同一个** store 时钟替代。
- 每个定时器都会让 Vue 调度器每秒跑一轮；页面多开（多 Tab）时叠加。
- `ChatStream` 的 `v-for` 直接渲染 `store.chat`（上限 500，见 `agents.ts:269` 附近先 push 后截断），勾选"显示日志"时再叠 `store.output`（上限 200，`agents.ts:277-278`）⇒ **最多 700 个 DOM 节点**每秒可能因新消息重排；500 行无虚拟滚动，低端机滚动时会掉帧。
- 另：`IdentityPanel.vue:290` 卸载时**有** `clearInterval`（已核对，无泄漏）；`agents.ts`/`world.ts` 是全局单例，不清理属预期。

**修复建议**

- 合并 1 Hz 时钟：单一 `clockStore.now`（`agents.ts` 已有），`world.ts`/`IdentityPanel` 改为 `computed(() => clockStore.now)`，把每秒 3 次变更降为 1 次。
- 聊天列表加**窗口化**（只渲染可视区 ±1 屏，`IntersectionObserver` 或现成虚拟滚动组件），或把上限从 500 降到 200（与 `persistHistory` 的 200 对齐）。
- "显示日志"开关默认关闭时不要创建 output 节点（若是 `v-show` 则 200 节点常驻，应改 `v-if`）。

**验证方式**

- Vue DevTools Performance 面板看每秒 render/componentUpdate 次数（预期修复前 3 波、修复后 1 波）。
- Chrome Performance 录 10s 滚动聊天列表，看是否出现 >16ms 帧（掉帧）。

---

## PERF-13 `sampleTerrain` 立方格字符串键查表（感知路径，O(w·h·cell²)）

- **严重度：低**
- **位置**：`mindcraft/src/agent/library/terrain_view.js:41-95`（关键：`:49-54` 建 Map、`:66-73` 双层 cell 循环）；调用点 `mindcraft/src/agent/library/skills.js:5818`

**证据摘录**

```js
// terrain_view.js:49-54
const byCol = new Map();
for (const r of rows) {
    const k = r.x + ',' + r.z;
    const cur = byCol.get(k);
    if (!cur || Math.abs(r.y - herY) < Math.abs(cur.y - herY)) byCol.set(k, r);
}

// terrain_view.js:66-73
for (let dz = 0; dz < cell; dz++) {
    for (let dx = 0; dx < cell; dx++) {
        const f = byCol.get((wx + dx) + ',' + (wz + dz));
```

**性能影响与量级**

- 默认 `radius=64, cell=VIEW_CELL=4` ⇒ `w=h=32`，`32×32×16 = 16384` 次**字符串拼键 + Map 查找**，外加把 `boxSurfaces` 返回的全部行（半径 64、y∈[cy-32, cy+32] ⇒ 最多 `129×129×65` 格查询域）逐条拼键入 Map。
- 每次感知/`surveyArea` 调一次；`skills.js:5818` 之后还接着 `renderTerrain`（再 O(w·h) 与一次 `robustRange` 排序）。属于"单次百毫秒级"的同步开销，不是每 tick，但在 `walkTo` 重规划期间叠加会放大 PERF-02。
- 更省的写法：`cell=4` 意味着 16 次查表只为选 1 个面，完全可以在**一次遍历**里按 `Math.floor((x-originX)/cell)` 直接归桶，O(rows) 而不是 O(w·h·cell²)。

**修复建议**

- 用整数键替代字符串拼键（位运算打包成单 number 键）。
- 直接在 `rows` 上做一次遍历：`cellX = Math.floor((r.x-originX)/cell); cellZ = ...`，与 `herY` 距离比较后写入 `Int16Array(w*h)`，删掉双层 cell 循环。

**验证方式**

- `sampleTerrain` 已经返回 `ms: Date.now() - t0` —— 直接用它对比修改前后。
- 配合 `trace_bus` 里 `skills.js:5806` 附近的 `scanInfo` 事件一起看。

---

## PERF-14 `getHistory()` 每次调用深拷贝全部 turns

- **严重度：低**
- **位置**：`mindcraft/src/agent/history.js:133-135`

**证据摘录**

```js
// history.js:133-135
getHistory() { // expects an Examples object
    return JSON.parse(JSON.stringify(this.turns));
}
```

**性能影响与量级**

- 每次调用把 `turns`（上限 `max_messages=30`，动作执行中最多 `2×`）做**完整序列化 + 反序列化**。单次约 30 条 × 数百字符 ⇒ 10–30 KB 字符串，**每次模型调用一次**。
- 与 PERF-08 的 `save()` 叠加时，同一批 turns 在一次回合里至少被序列化 3–4 次。
- 量级不大（毫秒级），列为"可顺手优化"，不是瓶颈。

**修复建议**

- 只做**浅拷贝**（`this.turns.map(t => ({...t}))`），或返回只读快照由调用方保证不改（项目内 `prompter` 只读不改）。
- 若调用方确实需要隔离，用 `structuredClone`（比 JSON 往返快且支持非字符串字段）。

**验证方式**

- `perf_hooks.performance.now()` 包住 `getHistory()`，看单次耗时随 `turns` 长度的变化。

---

## PERF-15 1 Hz 状态广播：每个面板连接都收全量 agents 状态（O(agents × panels)/s）

- **严重度：低**
- **位置**：`mindcraft/src/mindcraft/mindserver.js:3245`（`setInterval(..., 1000)`）、`:3300-3302`（逐 listener emit）

**证据摘录**

```js
// mindserver.js:3245
listenerInterval = setInterval(async () => {
// mindserver.js:3300-3302
for (const listener of agent_listeners) {
    listener.emit('state-update', states);
}
```

**性能影响与量级**

- 每秒：向**每个面板 listener** emit 一个包含**所有**在线 agent 全量状态的 `states` 对象。socket.io 对每个 emit 各自做一次序列化 ⇒ 成本 `O(N_agents × N_panels)` 每秒。
- 量级估算：10 agent × 全量状态（位置/背包/附近实体列表）约 20–40 KB/帧 ⇒ 每秒 200–400 KB × 面板数。面板开 3 个 Tab 就是约 1 MB/s 的序列化（本机回环，CPU 侧为主）。
- 好消息：轮询本身有"上一轮没跑完就跳过"（`:3246-3248` `polling` 标志）与 5s/6s 超时兜底，**不会叠加挂起**；`unref` 也做了（`:3308`）。所以这是"常量级浪费"，不是泄漏。

**修复建议**

- 按 listener 订阅的 agent 名做**过滤/裁剪**（面板通常只看一只 bot），或只在状态**有变化**时推送（对 `states` 做浅比较）。
- 大数据（地图/地形）已经走按需 `request-*`（`:3319` 后的注释确认），这条只需处理高频小对象。

**验证方式**

- 面板侧统计 `state-update` 每秒字节数（`socket.on` 里打点），对比"订阅 1 只 vs 全部"。

---

## 核对后判定为「已加固 / 不成立」的项（避免重复劳动）

| 位置 | 结论 |
| --- | --- |
| `trace_bus.js:16` | 环形 400 条硬上限 + `shift()`，**不增长**；`onPush` 返回解绑函数，无订阅泄漏 |
| `web/src/stores/agents.ts:277-278` | `store.output` 有 `MAX_OUTPUT` 截断；`chat` 上限 500（先 push 后截断） |
| `mindserver.js:150` | bot-output 环形缓冲 500 条 + 自增 seq，有界 |
| `web/src/components/IdentityPanel.vue:290` | `onUnmounted` 里 `clearInterval(tick)`，无定时器泄漏 |
| `history.js:250-300` | `appendFullHistory` 已改成"退 `]` → 追加 → 补 `]`"的尾部写，**不再 O(n²)**（r4 已修） |
| `history.js:424-520` | `capSize` 有 20KB 硬上限（按 UTF-8 字节），`memory_bank` 保留最新 120 条（r4 / BOT-010 已修） |
| `terrain3d.js:354-359` | `scanSphere` 入口硬夹 `≤32`，防止调用方传 64 把主线程按住数秒（第13条已修） |
| `board_scheduler.js:767,846` | 心跳 `setInterval` 有对应 `clearInterval`（A5-8 已修） |
| `TerrainCanvas.vue:160-190` | 实例几何/材质在重建与卸载时 `dispose()`，marker 只建一次（WEB-004/005 已修） |
| `query_target.js:61-64`、`loop_lag.js:70` | 定时器 `unref()`，不阻止进程退出 |
| `mindserver.js:3245-3268` | 1 Hz 轮询有重入保护 + 每 agent 5s 超时 + 整轮 6s 兜底（R6 #31 已修） |
| `conversation.js:90-142` | `connection_monitor`/`connection_timeout` 都有对应 `clearInterval`/`clearTimeout` |
| `board_client.js:537,602` | `_attempts` 有 delete 路径（只在 `_stoppedJobs`/`_dirty` 上发现问题） |

---

## 按影响排序简表

排序依据：① 是否在**在线热路径**上阻塞主线程；② 触发频率；③ 是否**无界**或随运行时长恶化；④ 修复成本。

| 排名 | ID | 严重度 | 位置 | 一句话 | 频率 / 量级 |
| --- | --- | --- | --- | --- | --- |
| 1 | PERF-02 | 高 | `executor.js:42,1018,1058,1077` + `terrain3d.js:346` | `walkTo` 每轮同步跑 O(r³) 球扫描（≈20 万次 blockAt）+ 8 万节点 A* | 每 16 格移动一次；单次百毫秒～秒级主线程阻塞 |
| 2 | PERF-01 | 高 | `mindserver_proxy.js:205,210-256` | `get-terrain` 全库装载 + 3 次遍历 + base64 放大 | 每次「加载地形」；峰值内存约行数据 3–4 倍 |
| 3 | PERF-03 | 高 | `path_3d.js:132-141,146` | `plan3D` 每轮全量装 bbox 面集（字符串键 Map）+ readFails | 随"到目标距离²"增长；每轮一次 |
| 4 | PERF-04 | 中 | `executor.js:440` + `query_safe.js:235` | 每步两次同步 SQLite 列查询 | 每步 2 次；100 步 = 200 次查询 |
| 5 | PERF-05 | 中 | `terrain3d.js:711(死代码),627,641` + `mindserver_proxy.js:246` | `fail` 表只增不清，`pruneFails` 无调用者；地图请求 `ttlMs:Infinity` 全表读 | 随运行时长单调增长 |
| 6 | PERF-06 | 中 | `TerrainCanvas.vue:271-284,353` | `visibilitychange` 从未注册 ⇒ rAF 永久 60fps | 地形页开着的每一秒 |
| 7 | PERF-07 | 中 | `agent.js:1150-1153` + `heartbeat_loop.js:35-71` | 心跳循环无退出条件，断线后 300ms 空转刷日志 | 约 1.2 万行/小时日志 |
| 8 | PERF-08 | 中 | `history.js:344-400,424-427` + `agent.js:790,929` | 每条消息 2–4 次 20KB 全量序列化 + 同步写盘 | 每消息/每命令一次 |
| 9 | PERF-09 | 中低 | `board_client.js:211-212` | `_dirty` 只写不读不清，进程内无界增长 | 每次 `board:changed` 一条 |
| 10 | PERF-10 | 中低 | `outcome.js:18-20` + `action_manager.js:519-534` | `bot.output` 写入侧无上限，长动作 O(n²) 拼接 | 长动作期间每日志一行 |
| 11 | PERF-11 | 中低 | `backup-world.ps1:923,1006` + `verify-world-backup.ps1:267,447` | 备份/校验同一份数据被全量读 3–4 遍（含 2 次 SHA256） | 每次备份/校验 GB 级 × 多遍 |
| 12 | PERF-12 | 低 | `agents.ts:300`,`world.ts:470`,`IdentityPanel.vue:287`,`ChatStream.vue:116` | 三路 1 Hz 时钟各触发一轮渲染；聊天 500 行无虚拟滚动 | 每秒 3 波重渲染 |
| 13 | PERF-13 | 低 | `terrain_view.js:41-95` → `skills.js:5818` | `sampleTerrain` 用字符串键做 16384 次查表 | 每次感知/勘测一次（百毫秒级） |
| 14 | PERF-14 | 低 | `history.js:133-135` | `getHistory()` 每次 JSON 往返深拷贝 | 每次模型调用一次 |
| 15 | PERF-15 | 低 | `mindserver.js:3245,3300-3302` | 1 Hz 向每个面板 emit 全部 agent 全量状态 | O(agents × panels)/秒 |

---

## 建议的修复批次（供派单参考）

1. **第一批（热路径阻塞，直接对应"断线/卡顿"）**：PERF-02 → PERF-03 → PERF-01。共同点是"同步重活占满主线程"，且能用同一套分块缓存 + 让出事件循环的办法收敛；建议一起做，避免三次改同一段。
2. **第二批（无界/泄漏，越早越省）**：PERF-05（`pruneFails` 接线 + `ttlMs` 收敛）、PERF-09、PERF-10、PERF-07。
3. **第三批（前端与运维）**：PERF-06（一行 `addEventListener` + 按需渲染）、PERF-12、PERF-11。
4. **顺手项**：PERF-08、PERF-13、PERF-14、PERF-15。

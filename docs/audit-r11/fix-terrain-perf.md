# 地形执行层性能修复（R11 · t9）

- 施工单：**t9 — PERF-02/03/04/09/10/13**（依赖 t6 的 PERF-05 已落地）
- 写域（只改了这些）：`mindcraft/src/agent/library/{terrain3d,path_3d,executor,query_safe,terrain_view,board_client,outcome}.js`、`mindcraft/src/agent/action_manager.js`
- 未触碰：`mindserver_proxy.js`、`skills.js`、`conversation.js`、`web/**`、任何 `bots/**` 存档；**没有** git commit/push，**没有** 跑 `-Apply` 或写生产存档的脚本
- 一次性探针：`mindcraft/tmp/r11_terrain_perf_probe.mjs`（+ 日志 `mindcraft/tmp/r11_terrain_perf_probe.log`）。它从 **git HEAD** 取出改动前的三个模块做 A/B，只在 `mkdtemp` 出来的临时目录建库，跑完即删

---

## 0. 一句话结论

四条热路径的**主线程连续占用**都降下来了，且**输出与旧实现逐字等价**（不是"看起来一样"，是探针里逐行/逐节点比对的结果）：

| 项 | 指标 | 改前 | 改后 | 依据 |
|---|---|---|---|---|
| PERF-02 | walkTo 每轮 `bot.blockAt` 次数（r=32，8 轮） | 1,096,520 | 260,083（**4.2×↓**） | 探针 §B |
| PERF-02 | walkTo 单轮**最大连续阻塞** | 42–67 ms | **12–17 ms** | 探针 §B（1ms 心跳测最大间隔） |
| PERF-02/03 | `plan3D` 一次规划（60 格对角，1.5 万面） | 65 ms | **22 ms**（2.9×↓） | 探针 §C，path 完全一致 |
| PERF-02/03 | `plan3D` **最坏情况**（6.6 万节点、目标不可达） | 1140 ms | **422 ms**（2.7×↓） | 探针 §C2，判定一致 |
| PERF-03 | `readFails` 50 次读（2 万条 fail） | 1065 ms | **21 ms**（50×↓） | 探针 §D |
| PERF-04 | 列查询 1000 次（执行层每步用） | 3.6 ms | **0.6 ms**（5.6×↓） | 探针 §H |
| PERF-10 | 2 万行日志写入后 `bot.output` 长度 | 2,457,780 字符 | **95,668**（上限生效） | 探针 §F |
| PERF-13 | `sampleTerrain` 单次（32×32 视图） | 13.10 ms | **9.80 ms** | 探针 §E，输出逐格相同 |
| PERF-09 | `_dirty` 集合大小（2 万条推送后） | 无界（只增不减） | **≤512** 且真的被消费 | 探针 §G |

环境：Node **v24.16.0** / Windows；数字是同一进程内 A/B，不含磁盘冷启动。

---

## 1. PERF-02 + PERF-03：`walkTo` 每轮同步重做全量地形装载

### 1.1 缺陷原貌（改动前）

```js
// executor.js:42   调用方以为扫 36 格
const SCAN_R = 36;
// terrain3d.js:414 实现里硬夹到 32 —— 口径不一致（审计单列了一条）
const SCAN_MAX_RADIUS = 32;
```

每轮 `walkTo`（每走 ~16 格一次）都做：
1. `scanSphere(r=32)`：圆内 3128 列 × 最多 65 行 = **13.7 万次 `bot.blockAt`**，每列一组 `DELETE`+`INSERT`，全部在**一个同步事务**里；
2. `plan3D(...)`：把 bbox 内全部行 `.all()` 物化成对象数组，再用 `"x,y,z"` **字符串键**塞进 `Map`（A* 每个节点要查 4~10 次面集）；
3. `readFails()`：每轮一条 SQL 取最多 10 分钟内的全部失败点。

### 1.2 改法

**(a) 半径口径统一（PERF-02 第⑥条）**

`terrain3d.js:136` 导出唯一常量 `SCAN_MAX_RADIUS = 32`；`executor.js:59` 改成 `const SCAN_R = SCAN_MAX_RADIUS`。

> 为什么取 32 而不是把上限放开到 36：旧代码**事实上一直只扫 32**（36 被硬夹），
> 所以"都按 32"是**零行为变化**的一侧；取 36 会立刻把每轮成本抬 27%
> （圆面积 ∝ r²），且规划视距只有 `LOOK_AHEAD=16`，多出来的数据没人用。

**(b) 扫描拆成"纯读"+"写库"+"枚举"（`terrain3d.js`）**

| 符号 | 行 | 职责 |
|---|---|---|
| `discColumnBoxes(cx,cy,cz,r)` | `:687` | 纯算术：球内列 + 每列 y 区间，打包成 stride=4 的 `Int32Array` |
| `scanOneColumn(bot,wx,wz,yTop,yBot)` | `:529` | 纯读：一列的观测（**列扫描本体逐字保留**原实现，含全部事故注释） |
| `writeColumn(s,baseDir,wx,wz,col)` | `:657` | 只覆盖本次观测区间；顺便精确失效该列缓存 |
| `scanSphere(...)` | `:468` | 同步整球（行为与旧实现**逐行相同**，`map_query`/`skills` 照旧用） |
| `scanSphereIncremental(...)` | `:743` | **walkTo 用的新入口**：增量 + 分批 + 让出 |

**(c) 增量：只扫新进入走廊的列**

`scanSphereIncremental` 持有一个 `state.colAge: Map<列整数键, 上次扫它的轮次>`：

- 球内**没扫过**的列 → 必扫（这就是"新进入走廊的月牙"）；
- 扫过的列 → 按 `SCAN_REFRESH_ROUNDS = 16` 老化重扫；
- 没加载到任何方块的列（`loaded === 0`）→ **2 轮后重试**（区块可能只是暂时没加载），
  而不是等满 16 轮，避免"一趟长路把早期空白一直带在库里"；
- 缓存超过 8192 列时只保留**当前球内**的列（球外下次进来自动重扫）⇒ 不会随行走距离无界增长。

**每轮扫多少列因此是有上界的**：`新进入走廊的月牙 + 圆内列数/16`。

> 一个容易被漏掉的边界（本单实现时踩到并修掉）：**列龄只在 `COMMIT` 成功之后才记**。
> 先记后提交的话，一批回滚（磁盘满 / 库被锁）会留下"已扫过"的假象 ——
> 那些列的写入被 `ROLLBACK` 了，却要再等 16 轮才会重扫，库里就会长期缺这段地形。
> 所以每批把 `[列键, 龄]` 攒在 `ageUpdates` 里，`COMMIT` 之后再落到 `colAge`。

**(d) 分批 + 让出事件循环**

每 `SCAN_BATCH_COLUMNS = 200` 列**一个独立事务**，批间 `await setImmediate`。

> 为什么每批各自 `COMMIT`，而不是一个大事务挂着让出：
> 让出期间别的代码可能用**同一个缓存连接**查库；长事务会把它们卷进我的回滚，
> 还会长时间持有写锁（`busy_timeout=3000` 一到就是别人的失败）。

**最坏主线程连续占用** = 一批 = `200 列 × ≤65 行 ≈ 1.3 万次 blockAt` + 200 组 `DELETE/INSERT`
⇒ 探针实测 **12–17 ms**（改前一轮 42–67 ms，且改前是"必须一次做完"）。

**(e) 面集键改整数（PERF-03）**

`path_3d.js:152` 起，键从 `"x,y,z"` 字符串改成**包围盒内局部整数**：

```js
K = ((x - x0) * WZ + (z - z0)) * WY + (y - yLo)     // bbox 外返回哨兵 -1
```

- 三个跨度取自本次 bbox，乘积典型值几百万（最坏 2^40 量级）⇒ `< 2^53`，**精确无碰撞**；
- `surf` / `seen` / `came` 三个 Map 全部换成整数键；
- ⚠️ 哨兵是 `-1` 而**合法键从 0 开始**，所以所有"键存在吗"的判断必须写
  `!== null`（不是真值判断）——`goalKey !== null`、`while (ck !== null && ...)` 两处就是为此改的。
  这类"键换成整数、判据没跟着改"的坑会在**起点恰为 bbox 原点**时静默截断路径，已在注释里写明。

**(f) `readFails` 短 TTL 缓存（PERF-03 第④条）**

`terrain3d.js:163` `FAIL_READ_CACHE_MS = 3000`；`readFails()` 默认走缓存，
`recordFail` / `clearFail` / `pruneFails` 都会 `invalidateFailCache(dir)`。
显式传 `now`（测试/回放）或 `cacheTtlMs: 0` 时不走缓存 —— **时间语义必须可精确复现**。

### 1.3 等价性证据（不是"看起来一样"）

探针从 `git HEAD` 取出改动前的 `terrain3d.js` / `path_3d.js` 动态 import，同一个合成世界对比：

| 断言 | 结果 |
|---|---|
| `scanSphere` 新旧返回计数一致 | ✅ `cells=3349 columns=3128 chunks=16` |
| `scanSphere` 新旧写出的 `surf` 表**逐行相同** | ✅ 3349 行，dump 相等 |
| `plan3D` 新旧 **path / nodes / cost / surfaces 完全相同** | ✅ 204 步 / 729 节点 / 217.9 |
| `plan3D` 最坏情况（6.6 万节点）判定相同 | ✅ 都是 `ok`、65821 节点 |
| 增量扫描**不造面**（每行都落在实心方块上） | ✅ 7665 行全部有据 |
| 增量扫描在 **16 轮老化窗口后收敛到冷启动全扫** | ✅ 逐行相同 |
| `forceAll`（规划失败后的重扫）等于冷扫 | ✅ 逐行相同 |

> 增量扫描**不保证**与"每轮全扫"时刻等价 —— 这是设计取舍，写在代码注释里：
> 球边缘列（`dyMax=0`）的扫描窗口只有 `cy` 一格，中心一变窗口就变；
> 老化窗口保证**任何一列 16 轮内必被重看**，加上她挖/垫时的
> `forgetSurface` / `noteDugSurface` 精确更新，才是"新鲜度"的完整答案。
> （探针一开始断言"⊆ 冷扫"是**错的**：冷扫在别的中心下窗口更窄，少看的那部分
>  恰恰是增量看过的 —— 这条否定结论也一并留在探针里，避免下一个人重复踩。）

---

## 2. PERF-04：执行层每步两次同步 SQLite 列查询

### 2.1 缺陷

`executor.js:440`（**改动前**行号）查一次列做落点判据，紧接着 `query_safe.fallRisk`
（`query_safe.js:235`，改动前）对**同一个 (x,z)** 再查一次 —— 一步两次同步查询，100 步 = 200 次。

### 2.2 改法

1. `terrain3d.js:885` 新增 `columnSurfacesCached(baseDir, x, z, {ttlMs})`：
   按列缓存（默认 `COLUMN_CACHE_MS = 1500`），上传 2048 条上限，超了整体丢弃。
2. **精确失效**：所有写 `surf` 的地方（`writeColumn` / `saveSurfaces` / `forgetSurface` /
   `noteDugSurface` / `clearChunk`）都只删它动过的那一列 —— 粗粒度失效在这里纯属浪费。
3. `execStep`（现 `executor.js:467`）只查一次，把数组经 `opts.column` 传给 `fallRisk`
   （`query_safe.js:239` 起：
   `Array.isArray(opts.column) ? opts.column : columnSurfacesCached(...)`）。

**最坏主线程占用**：一次列查询 ≈ 4 µs（探针 §H：1000 次 3.6ms）；命中缓存 0.6 µs。
一步 2 次 → 1 次，且同一步内第二次是纯内存。

---

## 3. PERF-09：`board_client._dirty` 只写不读不清

### 3.1 选型：**实现消费侧**（不是删字段）

理由（也写在 `board_client.js:120` 起的注释里）：这个集合表达的是
**"镜像里这张单的字段不全"** —— `board:changed` 推送只带 `id/state/priority`，
整张单要靠 `refresh()`/`getAsync()` 补齐。删掉字段等于把这个信息彻底丢掉
（镜像看起来总是完整的，那才是更危险的错）；而实现消费侧只要两行。

### 3.2 改法

| 位置 | 行为 |
|---|---|
| 构造函数 `:136` | `this._dirty = new Set()`（原来靠 `_onChanged` 里 `?? new Set()` 懒建） |
| `_onChanged` `:240` | `add(id)`；超过 `DIRTY_MAX = 512`（`:45`）就丢**最早**的那批标记 |
| `refresh()` `:510` | 拉到某张单的完整字段 → `delete(job.id)` ← **消费侧 1** |
| `getAsync(id)` | 成功 → `delete(job.id)` ← **消费侧 2** |

上限量级依据：`jobs` 表从不删除（只改状态），所以"历史上出现过的 job id 数"是无界的；
512 远大于任何一次 refresh 的服务端 LIMIT 窗口，超过它说明"漏了很多推送"，此时丢标记安全
（读路径仍以服务端 ack 为准）。

---

## 4. PERF-10：`bot.output` 写入侧无上限（长动作 O(n²)）

### 4.1 改法（`outcome.js` 重写）

- `logLine` 追加后，`bot.output.length > LOG_SOFT_LIMIT`（= 2×`MAX_LOG_CHARS`=128KB）时，
  截成 `truncateHeadTail(text, MAX_LOG_CHARS)`：**头 1/4 + 尾 3/4**，省略标记也算在长度里
  （所以"截完仍超"的二次循环不可能发生）。
- `action_manager.getBotOutputSummary()` 的 `MAX_OUT=1500` **保留为第二道**，口径也统一成
  头 1/4 + 尾 3/4（复用 `truncateHeadTail`，两处不再各写一套）。

### 4.2 一个必须记下来的实测发现（否则我会把它修坏）

第一版是"**每写一行就判一次**上限"，探针立刻抓出问题：

| 实现 | 2 万行 × ~120 字符耗时 |
|---|---|
| 无上限（旧） | 2 ms（V8 的 `s += x` 是 rope，追加 O(1)） |
| 每行都截断 | **1314 ms**（每行 65 µs —— 把 O(n²) 从拼接搬到了截断） |
| **2× 滞后截断（采用）** | **7 ms** |

所以上限要"硬"、检查要"滞后"：**稳态 ≤ 64KB，瞬时峰值 ≤ 128KB**，
每增收 64KB 才付一次摊平成本 ⇒ 总成本 O(n)，单次拷贝量是常数。

---

## 5. PERF-13：`sampleTerrain` 16384 次字符串键查表

- 旧实现：① 整个盒子收进 `Map<"x,z",面>`；② 对**每个输出格**再套 `cell×cell` 双层循环查表
  ⇒ 默认 `radius=64, cell=4` 时 `32×32×16 = 16384` 次临时字符串键构造 + Map 查表。
- 新实现（`terrain_view.js`）：**一次遍历行 + 一次除法**装箱
  （`Math.floor((x-originX)/cell)`），每格用 `Int32Array bestD` 记"离她最近的面的距离"，
  `d >= bestD[idx]` 就跳过 ⇒ 同距离取先到的那一行，与原实现的 tie-break **逐格等价**（探针已比对）。
- 实测：**13.10 ms → 9.80 ms**（32×32 视图），输出 `heights`/`kinds` 逐格相同。

---

## 6. 一条否定结论（试过、量过、**没采用**）

审计建议里提到"重活搬 `worker_threads` 或每 N 列 `await setImmediate()`"，
以及"面集改成不物化的逐行读"。后者我试了 `StatementSync.iterate()`：

| 场景 | `.all()` | `iterate()` |
|---|---|---|
| 面集装载 14695 行 | **9.3 ms** | 16.1 ms |
| `sampleTerrain` 32×32 | **9.80 ms** | 16.79 ms |

迭代器每行都要走一次 JS 迭代协议并分配一个行对象，而 `.all()` 是一次原生批量装配
⇒ **慢约 1.7–2 倍**。这两处都是"每轮/每次感知都跑"的热路径，**主线程占用优先**，
所以**不采用 iterate**（结论写进了 `terrain3d.js` 的注记，免得下一个人再试一遍）。

`worker_threads` 也没上：扫描依赖 `mineflayer` 的 `bot.blockAt`（活连接、不可序列化），
搬进 worker 需要复制整套世界快照 —— 收益不抵复杂度，而"分批 + 让出"已经把单次占用
压到 12–17 ms（低于 300ms 心跳的一个数量级内）。

---

## 7. 验证

| 命令 | 结果 |
|---|---|
| `node --check` × 8 个改动文件 | ✅ 全通过 |
| `npx eslint`（8 个文件） | ✅ 干净（0 输出） |
| `node tools/lint_hard.mjs` | ✅ `no-undef = 0 · no-floating-promise = 0`（190 文件） |
| `node tools/terrain3d_unit.mjs` | ✅ 4/4 |
| `node tools/terrain_scan_preserve_unit.mjs` | ✅ 10/10（含"区块没加载不改原数据""只替换已观测区间"） |
| `node tools/terrain_scan_fail_unit.mjs` | ✅ 18/18（扫描失败不规划、重扫失败不再规划） |
| `node tools/path3d_tunnel_unit.mjs` | ✅ 3/3（横向隧道 dig 边） |
| `node tools/scan_scale_unit.mjs` | ✅ 5/5 |
| `node tools/board_b3_unit.mjs` | ✅ 23/23 |
| `node tools/unit_all.mjs` | ✅ **165/165 脚本通过，5 跳过**（`process.exit(failed===0?0:1)` ⇒ exit 0 = 零失败脚本；web_dist / bot001 等此前的红均已随他人写域落地而转绿） |
| `node --expose-gc mindcraft/tmp/r11_terrain_perf_probe.mjs` | ✅ **21/21**（A/B 等价性 + 前后数字），日志 `mindcraft/tmp/r11_terrain_perf_probe.log` |

---

## 8. 最坏主线程占用的逐条口径（施工单要求）

| 路径 | 最坏情况主线程连续占用 | 说明 |
|---|---|---|
| `scanSphereIncremental` 单批 | **≈12–17 ms**（实测） | 200 列 × ≤65 行 `blockAt` + 200 组写；批间 `setImmediate` |
| `scanSphereIncremental` 冷启动一轮 | ≈16 批 × 12–17 ms，**中间有 16 次让出** | 首次 walkTo / `forceAll` |
| `plan3D` 正常规划 | **≈22 ms**（实测，1.5 万面 / 729 节点） | 同步；整数键后 2.9×↓ |
| `plan3D` 最坏 | **≈422 ms**（实测，6.6 万节点、目标不可达） | **仍是同步的**，见残余风险 R1 |
| 单步落点/坠落判据 | ≈4 µs（一次列查询，命中缓存 0.6 µs） | 每步 2 次 → 1 次 |
| `readFails` | 首次 ≈21 ms / 2 万条，之后 3 秒内 0 | 缓存 |
| `sampleTerrain` | ≈9.8 ms | 每次感知/勘测一次 |
| `logLine` | 每次追加 ≈O(1)（rope），每 64KB 一次摊平 | 稳态 ≤64KB |

---

## 9. 残余风险 / 交接

1. **`plan3D` 最坏情况仍是主线程同步 422ms**（改前 1140ms）。它只在
   "整片开阔地 + 目标不可达 + 搜索空间 6 万节点以上"时出现，正常游走是 22ms。
   要彻底消除只能把 A* 改成可让出的迭代器（或搬 worker），**本单没做**——
   那会改 `plan3D` 的同步契约（`skills.js` 等多处直接同步调用），属于新的一单。
   建议后续：给 `plan3D` 加 `maxMs` 预算并在到点返回现有的 `BUDGET` 码（行为变更，需单独评审）。
2. **增量扫描的"新鲜度"边界**：别的玩家在她附近改地形时，最多 **16 轮**才会被重看
   （她自己挖/垫走 `forgetSurface`/`noteDugSurface`，是即时的）。这是"每轮成本有上界"
   的代价，已在代码注释与本文档写明；若要更紧，把 `SCAN_REFRESH_ROUNDS` 调小，
   每轮成本按 `圆内列数 / N` 线性上升。
3. **列缓存 1.5s 的跨进程窗口**：别的进程改库，本进程最多 1.5s 内仍用旧列。
   同一进程内的写（扫描/挖/垫）都是精确失效，不受影响。
4. **`readFails` 缓存 3s**：本进程的 `recordFail`/`clearFail`/`pruneFails` 都失效缓存；
   跨进程写入最多滞后 3s。
5. **t6 交接项全部保留**：`surfGrid` / `surfExtent` / `readFailsInBox` / `startFailPruner`
   签名与语义未动；三个硬上限常量（`SURF_GRID_MAX_ROWS` / `FAIL_BOX_LIMIT` / `FAIL_MAX_ROWS`）
   未动；`pruneFails(baseDir,{ttlMs,now,maxRows})` 的"TTL + 行数上限"两层语义未动
   （只多了一行 `invalidateFailCache`）；`boxSurfaces` 返回值形状未动。
6. `sampleTerrain` 的 `heights` 语义未变（`-32768` = 这一格没有数据），
   `renderTerrain` 未改一行。

---

# r12：plan3D 时间预算（t25）

> 本文上一节（§9 残余风险 R1）写着：「`plan3D` 最坏情况仍是主线程同步 422ms……
> 要彻底消除只能把 A* 改成可让出/异步」。r12 做的是**有界化**这一步（不动同步契约）：
> 最坏情况从「无界 422ms」变成「约 200ms + 一个可识别的预算失败」。

## 1. 改了什么（只动两个文件）

| 文件 | 改动 |
|---|---|
| `path_3d.js` | 新增 `maxMs` 选项（默认 `DEFAULT_PLAN_MAX_MS = 200`）、`PLAN_BUDGET_CHECK_EVERY = 256` 的固定间隔检查、`budget` 诊断字段；超预算走既有 `BUDGET` 码 |
| `executor.js` | `walkTo` 显式传预算（`PLAN_MAX_MS`，可被 `walkTo({planMaxMs})` 覆盖）；失败文案与 `data` 带上「已扩展 X 节点 / 用时 Y ms / 预算 Z」；`plan-fail` 事件带 `budget` |

**没有**新造错误码：预算用尽仍是 `plan3D` 的 `BUDGET`，到 `walkTo` 层仍折成契约码
`NO_PATH`（`BUDGET` 不在 `contract.CODES` 里，`fail('BUDGET')` 会直接抛），
但**可区分性**由三个字段保证：`data.budgetExhausted === true`、
`data.planBudget = {kind,nodes,ms,maxMs,maxNodes}`、以及文案里的那三个数字。

## 2. 默认值为什么是 200ms

三个约束一起看：

1. **心跳约束**：`heartbeat_loop.js` 的心跳 300ms 一拍。预算是"单次规划占住主线程的上界"，
   必须 < 300ms，否则一次规划就跨过一拍 ⇒ 真的会断线。取 200ms 留 ~100ms 给同一轮里的
   扫描 + 执行 + 其它 tick。
2. **正常规划必须毫无影响**：实测正常规划 **22ms**（1.5 万面 / 729 节点）⇒ 留了约 **9 倍**余量。
   按实测单节点成本 ≈6.4µs 换算，200ms ≈ **3.1 万节点**，是正常规划节点量的 40 倍。
3. **要压住的正是极端情况**：t9 那类 6.6 万节点 / 422ms 的病态地图在 200ms 处停 ⇒
   阻塞减半，且失败可识别。

预算**不是写死在函数体里**的：`plan3D` 读 `opts.maxMs`，`walkTo` 读 `opts.planMaxMs`
并把它透传下去（默认 `PLAN_MAX_MS = DEFAULT_PLAN_MAX_MS`）。长距离/复杂地形的调用方
可以显式放宽，传 `Infinity` = 关掉预算。

**非法值口径**（这一条是自查时抓出来的）：`maxMs === Infinity` 才关预算；
`NaN / 0 / 负数 / undefined` **一律回落到默认 200ms**。
一开始我写成"非有限值就当 Infinity"，那等于一个手误（`maxMs` 算成 `NaN`）就让本项修复
整体静默失效 —— 探针里专门留了一条断言守它（`健壮性：maxMs=NaN/0/负数/undefined 都回落到默认预算`）。

## 3. 检查间隔为什么是 256 个节点

- **不是每个节点都调 `Date.now()`**：单节点扩展实测 ≈6.4µs，高频 `Date.now()` 会变成自己制造的开销，
  也让扩展成本的方差变大。
- **尾巴**：超预算最多再多跑 `间隔 × 单节点成本` = 256 × 6.4µs ≈ **1.6ms**。
  实测超调 **0–4ms**（预算 200ms ⇒ 实测 201.3ms 返回）。
- 判定用 `(nodes & 255) === 0`（位与）而不是取模；`deadline === Infinity` 时整条判断**短路**，
  关掉预算就一次额外 `Date.now()` 都不调（等价性用例就靠这条）。
- ⚠️ 由此有一个**必须知道的边界**：预算检查要等到**第 256 次扩展**才会第一次看时钟。
  所以"节点数本来就少于 256 的小图"永远不会触发时间预算（它们本来也只要几毫秒）。

## 4. 超预算是"失败"还是"部分路径"？

与既有 `maxNodes` 语义**完全一致**：预算到点就停止搜索，然后**先走"朝目标退化"那条路** ——
如果已经访问过比起点更接近目标的节点，就返回一条**可用**的部分路径（`ok:true` + `budget` 字段），
`walkTo` 会照常走这 10 步、下一轮重新规划；只有退化也拿不到更近的节点时，才返回 `BUDGET`。

实测两种结局都出现过（这正是设计意图，不是偶然）：
- 病态地图（320×320 平地 + 虚空环）：默认预算下 **ok（部分路径）**，30,720 节点 / 201ms；
- 走廊图（房间在图里、目标在墙外，退化无解）：`BUDGET` + `kind='time'`。

## 5. 实测数字（`mindcraft/tmp/r12_plan_budget_probe.mjs`，22/22 通过，日志 `tmp/r12_plan_budget_probe.log`）

### 5.1 等价性（`maxMs = Infinity` ⇒ 与改动前逐字节一致）

旧实现从 **git HEAD** 取出（`old_r12/old_path_3d.mjs`）在同一张库上对比：

| 用例 | 结果 |
|---|---|
| 正常对角 60 格（729 节点） | ✅ `ok code=- nodes=729 cost=217.90399999999988` |
| 病态 6.6 万节点（65821 节点） | ✅ `nodes=65821 cost=146.9159999999999` |
| 只找出口 `to=null` | ✅ `NO_PATH nodes=1` |
| 节点预算到顶（`maxNodes=500`） | ✅ `ok nodes=500 cost=146.91600000000003` |
| 默认预算下的正常规划 | ✅ 与改动前同一份 `path/nodes/cost` |

「返回形状」的约定：**没超预算的返回里不出现 `budget` 字段**（与改动前完全同形）；
`maxNodes` 到顶属于"超预算"，允许带 `budget.kind='nodes'`。

### 5.2 有界性

| 场景 | 改前（`maxMs=Infinity`） | 默认 200ms | 显式 400ms |
|---|---|---|---|
| 病态地图（6.6 万节点） | **420.5ms** / 65821 节点 | **201.3ms** / 30,720 节点 | **401ms** / 46,080 节点 |

⇒ 预算附近返回（超调 1.3ms），不再跑满 421ms；`maxMs` 可覆盖（200 → 400 时确实算得更久）。

### 5.3 可区分性

| 情形 | `code` | `budget` |
|---|---|---|
| 时间预算用尽 | `BUDGET` | `{kind:'time', nodes:256, ms:3, maxMs:1, maxNodes:80000}` |
| 节点预算到顶 | `BUDGET` | `{kind:'nodes', nodes:10, maxNodes:10, maxMs:null}` |
| 确实没路 | `NO_PATH` | **无该字段** |

`walkTo` 层实测文案（`planMaxMs: 1`）：

```
3D 规划失败（BUDGET，1225 个面）；**预算用尽**（时间：已扩展 256 节点 / 用时 4ms / 预算 1ms），
这**不代表没有路**，只是这轮没算完，还差 60 格
```

同时 `data.budgetExhausted === true`、`data.planBudget = {...}`，`plan-fail` 事件也带 `budget`
（trace_bus / 面板能直接看出"这轮是没算完"）。对照组（同一场景 `planMaxMs: Infinity`）返回
`NO_PATH` 且 `budgetExhausted` 不出现 —— 证明这个判据确实来自预算，而不是别的失败分支。

## 6. ⚠️ 这个改动会怎样"失效"——请务必让用户知道

预算用尽时，表现是**"这一轮走不过去"**（`NO_PATH` + 预算三要素），**即使地图上其实有路**，
只是这条路搜起来比预算更久。具体会在这些情况下出现：

1. **极端复杂/超大地图**：大面积开阔地 + 目标不可达（或极远）⇒ 搜索空间巨大。
   典型是"她想去的地方被一圈虚空/岩浆隔开"，A* 会先把近侧全部搜完。
2. **目标根本不在可达空间里**：这类局面以前会硬算到底（最坏几百毫秒到秒级），
   现在到 200ms 就放弃 ⇒ 表现为更快地报"走不过去"（对心跳更好，但对"她再试试"不利）。
3. **默认预算被下调/被调用方传了小值**：任何 `walkTo({planMaxMs})` 的小值都会放大这种现象。

**用户可见的副作用与建议**：
- 面板/日志里现在能直接看到「预算用尽（时间：已扩展 X 节点 / 用时 Y ms / 预算 Z）」——
  看到它就说明**是预算太紧，不是没路**，别当成地图错误去查；
- 需要"再算久一点"时，调用方显式传更大的 `planMaxMs`（例如 400），
  `Infinity` 关闭预算（= 回到 r11 的行为，最坏 421ms 会按住心跳）；
- 预算用尽是**每轮独立**的：`walkTo` 下一轮会重新规划（起点变了、地图可能也变了），
  所以它不会像"永久封路"那样卡死，只是**这一轮**不往前走。

### 已知未覆盖点（留给后续，不在本单写域）

- `skills.js:5892`（`!plan` 诊断命令的路线预览）也调 `plan3D`，**没有传 `maxMs`** ⇒ 吃默认 200ms。
  它视距只有 16 格（`margin: 20`），正常 22ms 量级，命中预算的概率很低；但它的失败文案目前
  只有「这一段走不通」，把预算用尽也归到那句话里 —— 严格说不够准确。`skills.js` 不在本单
  写域，建议后续在那处加一个 `plan.budget` 分支（一行 else-if）。
- `tools/bench_*.mjs`（基准脚本）同样吃默认预算；它们是诊断工具、不入 `unit_all` 门禁，
  若要"算到底"的基线数字，显式传 `maxMs: Infinity`。

## 7. 门禁假红：注释里写 `fail('BUDGET')` 会被 `tools/test_codes.mjs` 当成真实调用

这是本单收尾时被队长抓到的一条，值得单独记，因为**它不是本单功能的 bug，而是门禁的假阳性**。

### 7.1 现象

```
cd mindcraft && node tools/test_codes.mjs
  → FAIL 所有用到的错误码都已注册在 CODES 里  BUDGET
        src\agent\library\executor.js
```

但 r12 的实现**从来没有**把 `BUDGET` 传给 `fail()`：真实调用是
`fail(planCode, …)`，而 `planCode` 已经在上一步折成 `NO_PATH`
（`BUDGET` 不在 `contract.CODES` 里）。全文件唯一的 `fail('BUDGET')` 出现在
`executor.js:1191` 的**注释**里 —— 那行注释写的正是"`fail()` 传 `BUDGET` 会直接抛"。

### 7.2 两层修法（都要，缺一层就还会复发）

1. **改注释写法**（治当下）：`fail('BUDGET')` → 「`fail()` 传 `BUDGET` 会直接抛」。
   语义一字未变，只是不再出现那个字面量。顺手全文件 `grep -n "fail('"` 过了一遍：
   其余 12 处都是**真实调用**，且码（`NO_ITEM`/`NO_TOOL`/`STUCK`/`INTERNAL`/…）全部已注册。
2. **让扫描器剥注释**（治根）：`tools/test_codes.mjs` 在匹配前先 `stripComments()`。
   它按字符走状态机（code / 行注释 / 块注释 / 单引号 / 双引号 / 模板串），
   **字符串与模板串原样保留**（宁可少剥，不可漏扫），模板串里的 `${…}` 不动。

   为什么不能用两条正则偷懒（这两条都是"假红换成漏报"）：
   - 只认行首 `^\s*fail\(`：真实调用大量在行中（`if (!mapDir) return fail('INTERNAL', …)`）⇒ **漏真问题**；
   - `split('//')` 一把切：字符串里的 `//`（URL、正则字面量）会被当注释，把后面的代码吃掉 ⇒ **同样漏真问题**。

   另外加了一条**剥注释器自身的守卫**（免得"修假红的工具"自己坏掉没人发现）：
   `// fail('COMMENTED_CODE')` 必须消失、`'http://x/y'` 与行中 `fail('REAL_CODE')` 必须留下。

### 7.3 为什么这条必须写下来（不是琐事）

假红的代价不是"多看一行日志"：它会训练人**"这条门禁可以忽略"**。
而 `test_codes` 守的是「未注册 code ⇒ 运行时 `fail()` 直接 throw ⇒ 功能莫名崩溃且报错不指向根因」
这条真实事故模式（本仓已经踩过 4 次）。一条会因为**注释措辞**而红的门禁，
等于把这条防线变成了噪音 —— 所以要么让门禁准确，要么它迟早被 `--no-verify` 掉。

### 7.4 复跑结果

| 命令 | 结果 |
|---|---|
| `node tools/test_codes.mjs` | ✅ **6 PASS / 0 FAIL**（原 4 条 + 剥注释守卫 + `fail()` 抛异常；扫到 26 个码、全部已注册） |
| `node tools/unit_all.mjs` | ✅ **165/165 脚本通过，5 跳过**（exit 0） |
| `node tools/lint_hard.mjs` | ✅ `no-undef = 0 · no-floating-promise = 0` |
| `node tools/lint_ratchet.mjs` | ✅ tools/ 272 ≤ 272、src/ 0 ≤ 0（**未抬基线**） |
| `npx eslint tools/test_codes.mjs src/agent/library/{path_3d,executor}.js` | ✅ 干净 |
| `node tmp/r12_plan_budget_probe.mjs` | ✅ **22/22**（等价性 / 有界性 / 可区分性 / 健壮性） |

### 7.5 skills.js 预览路径补预算（t28）

r12 收尾时我自己点出的写域外尾巴，t28 正式补掉：`!plan` 的**路线预览**（`skills.planRoute`）
漏传 `maxMs`，并且把「预算用尽」和「确实没路」归成同一句「这一段走不通」——
等于把 executor 侧刚做出来的**可区分性**在这条路径上又抵消掉了。

**改动**（`src/agent/library/skills.js`，只动 `planRoute` 一处）：

| 项 | 改动 |
|---|---|
| 预算 | `const planMaxMs = opts.planMaxMs ?? DEFAULT_PLAN_MAX_MS;` 并传给 `plan3D` |
| 失败分支 | 新增 `plan.budget` 判据：预算用尽时 `reason` 换成「这一轮**没算完**（…已扩展 X 节点 / 用时 Y ms / 预算 Z）—— **不代表没有路**…」，并带 `reasonCode:'BUDGET'` / `budgetExhausted:true` / `planBudget` |
| 形状 | 成功返回与「确实没路」的返回**一个字段都没加**（只有预算用尽时才多三个字段） |

**预算取值为什么沿用 200ms 而不是"预览可以慢一点"**：预览和 walkTo 跑在**同一个 agent 主线程**，
心跳同样 300ms 一拍 —— 慢的是主线程，心跳照样发不出去。而预览只规划视距内 16 格
（`LOOK=16`、`margin=20`），实测正常规划 ≈22ms，200ms 已有约 9 倍余量。
要更深搜索的调用方显式传 `planRoute(bot, x, z, { planMaxMs })`，不要把默认值抬高去影响所有人。

**为什么不新增错误码**：`BUDGET` 仍不是 `contract.CODES` 里的契约码（`fail()` 传它会抛），
所以预览沿用 `ok:false` + 结构化字段；`reasonCode` 是**本地**字段，不进 `fail()` 实参
（`tools/test_codes.mjs` 只扫 `fail('X')`，不会被它触发）。

> `!plan` 命令（`commands/queries.js:526`，不在本单写域）会拼成
> 「去 (x,z) 没有可行路线：${reason}」—— 前缀那句"没有可行路线"在预算用尽时略不准确，
> 所以 `reason` **自己把话说全**（开头就点明"这一轮没算完、不代表没有路"）。
> 建议后续在那处加一个 `p.budgetExhausted` 分支（一行 if），把前缀也换掉。

#### 调用点清单（`src/` 下全部 `plan3D(`，均已显式传 `maxMs`）

| 文件:行 | 场景 | 预算 |
|---|---|---|
| `executor.js:1130` | `walkTo` 每轮规划 | `planMaxMs`（默认 200，可由 `walkTo({planMaxMs})` 覆盖） |
| `executor.js:1174` | 规划失败后的**重规划** | 同上（与首规划同预算） |
| `skills.js:5912` | `!plan` 路线预览（本单补） | `opts.planMaxMs ?? DEFAULT_PLAN_MAX_MS` |

`tools/bench_*.mjs` / `tools/probe_*.mjs` / `tools/test_*.mjs` **故意不改**：
它们是基准/真机探针，要的是"算到底"的基线数字，需要时应显式传 `maxMs: Infinity`
（改默认值会把它们的历史基线悄悄改掉，反而让 A/B 失真）。

#### 验证输出（`node tmp/r12_skills_preview_probe.mjs`，8/8 通过）

```
地图目录（临时）：C:\Users\...\Temp\r12-skills-xxxx/probe/worlds/w-.../overworld/map
预置走廊：861 个可站立面（x=-20..0, z=-20..20, y=64）
planMaxMs=1 → ok=false reasonCode=BUDGET reason="这一轮**没算完**（时间预算用尽：已扩展 256 节点 /
             用时 6ms / 预算 1ms） —— **不代表没有路**，只是这次搜索没走完。…"
planMaxMs=Infinity → ok=false reason="这一段走不通"
正常地图（默认预算）→ ok=true 途经点=17 nodes=17
```

| 断言 | 结果 |
|---|---|
| 隔离：库目录在临时 `MC_BOTS_ROOT` 下，不碰 `mindcraft/bots` | ✅ |
| `planMaxMs=1` ⇒ `reasonCode='BUDGET'` / `budgetExhausted=true` | ✅ |
| `planBudget` 带 nodes/ms/maxMs（maxMs 就是传进去的 1，kind='time'） | ✅ |
| 文案含「已扩展 X 节点 / 用时 Y ms / 预算 Z」+「不代表没有路」 | ✅ |
| 不再落到旧的「这一段走不通」 | ✅ |
| 对照（`Infinity`）仍报「这一段走不通」且无预算字段 | ✅ |
| 正常地图 + 默认预算仍成功，且成功返回不带预算字段 | ✅ |

`node tools/unit_all.mjs` → **165/165 脚本通过，5 跳过**（exit 0；t28 共跑两次，
第一次 `nav_lock_unit` 偶发红、第二次全绿，根因见下附）；
`lint_hard` 双 0；`lint_ratchet` 未抬基线；`test_codes` 6 PASS / 0 FAIL；
`node --check` / `npx eslint src/agent/library/skills.js` 干净。

#### 附：一条与本单**无关**的偶发门禁红（`nav_lock_unit` ⑤），已定位到确定性复现

t28 第一次跑 `unit_all` 时红了一条：

```
❌ nav_lock_unit  (exit 1)
FAIL ⑤ 两个无任务单的调用应互斥 … {"distinct":true,"seenOwners":["adhoc:1","adhoc:2"],
     "secondBlocked":false,"waited":340,"r1":"A","r2":"B","duringOwner":"adhoc:3"}
```

**不是本单引入的**（`nav_lock_unit.mjs` 只 `import nav_core.js`，不碰 skills.js / path_3d.js /
executor.js；单独跑 8/8、unit_all 前后两次也都 6/6）。根因定位在
`nav_core.acquireNav` 的轮询**判定顺序**：

```js
while (true) {
    if (_navOwner === null || _navOwner === owner) { …return 发放… }   // ① 先判"锁空吗"
    if (Date.now() - t0 >= waitMs) return null;                      // ② 后判"超时吗"
    await new Promise((r) => setTimeout(r, 100));                     // 轮询间隔 100ms
}
```

只要某一次轮询**恰好在持有者释放之后**醒来，① 就成立并直接发放 —— 永远走不到 ②。
于是调用方看到「waited（340ms）明显 > waitMs（250ms），却拿到了锁」，
测试里 `secondBlocked = (r2 === null && waited >= 200)` 因此为 false。
`nav_lock_unit` ⑤ 的前提是"`sleep(60)` 之后 A 仍持锁（A 内部 sleep 400ms）"——
unit_all 并发跑 165 个脚本时，这次轮询被拖到 340ms 才醒来，恰逢 A 已释放 ⇒ 红。

**确定性复现**（原脚本 `mindcraft/tmp/t28_navlock_mechanism.mjs`，2/2 通过、连跑 3 次稳定；t29 修掉该 bug 后，它已按"反向验证"惯例改造成 `mindcraft/tmp/t29_navlock_regression.mjs`，断言翻转为"不得再发放" —— 旧脚本会断言 bug 存在，留着会误导后来者，故已删除）：

```
PASS 基线：锁一直被占 ⇒ 超时返回 null（waitMs=50）          got=null waited=102ms
PASS ★ 竞态：超时后仍可能被发放锁（先判"锁空"、后判"超时"）  got=lock waited=100ms（waitMs=50）
```

复现手法：`waitMs=50`、持有者在 **60ms** 释放（已超时但还没到 t≈100 的那次轮询）⇒
那次轮询看到锁空 ⇒ 直接发放，`waited≈100 > 50`。

**建议修法**（`nav_core.js` 不在本单写域，交归属方）：把超时判断挪到发放判断**之前**，
或在发放前再确认一次 —— 语义上"超时就是超时"，不该因为某次轮询恰逢释放而发锁：

```js
if (Date.now() - t0 >= waitMs) return null;
if (_navOwner === null || _navOwner === owner) { …发放… }
```

（另一条可选：把 `nav_lock_unit` ⑤ 的 `sleep(400)`/`sleep(60)` 差值拉大，让测试对调度抖动不敏感。
两者都能止红，但**根因是 `acquireNav` 的判定顺序**，只改测试等于把语义 bug 留在生产里。）

---

# r12：acquireNav 超时后仍发放锁（t29）

> 这条是 t28 收尾时定位、captain 复核确认的**生产 bug**（不是测试脆弱）。
> 它落在 `nav_core.js`，与本文件其余章节的性能主题不同 —— 但同属"r12 收尾时从
> `nav_lock_unit` 的偶发红里挖出来的真问题"，所以记在这里，免得散在别处。

## 1. 缺陷：判定顺序让"有界等待"失效

`acquireNav(owner, waitMs)` 的公开契约是一句话：**`null = 等超时`**
（`nav_core.js` 的 JSDoc 原文）。旧实现的循环是：

```js
while (true) {
    if (_navOwner === null || _navOwner === owner) { …发放… return {release}; }  // ① 先判"能不能拿"
    if (Date.now() - t0 >= waitMs) return null;                                // ② 后判"超时"
    await new Promise((r) => setTimeout(r, 100));                              // 轮询间隔 100ms
}
```

**① 在 ② 之前** ⇒ 只要持有者恰好在某次轮询**醒来之前**释放，那一轮就先命中 ① ——
调用方在**超过自己声明的 `waitMs` 之后**仍然拿到了锁，② 永远走不到。

确定性复现（修前，脚本 `t28_navlock_mechanism.mjs`，现已被 `t29_navlock_regression.mjs` 反向验证取代）：
`waitMs=50`、持有者 60ms 释放（已超时、但还没到 t≈100 的那次轮询）⇒
`got=lock waited=100ms`。

真实触发场景就是 `nav_lock_unit` ⑤ 那次偶发红：B 的 `waitMs=250`，
但 unit_all 并发跑 165 个脚本时它的轮询被拖到 **340ms** 才醒来，
此刻 A（400ms 睡眠）已释放 ⇒ 直接发放 ⇒ `secondBlocked=false`、
`r2='B'`、`waited=340`。

## 2. 为什么这是生产 bug，而不只是"测试脆弱"

| 角度 | 说明 |
|---|---|
| **契约** | `null = 等超时` 是这个函数对外唯一承诺。超时还发锁 ⇒ 承诺失效。 |
| **上层据此算 deadline** | `goTo` 用 `Math.min(NAV_LOCK_WAIT_MS, Math.max(1000, deadlineMs))` 拿锁；调用方按"等不到就去做别的/换目标"安排后续。拿到锁时已经超过自己声明的期限 ⇒ 后续排期整体偏移，且**没有任何地方会报错**。 |
| **难查** | 它只在"持有者释放"与"轮询醒来"同时发生的切换点上出现；单跑永远绿，并发偶发。t28 那次红之前，它已经在仓里躺了很久没人发现 —— 是"偶发红"而不是"稳定红"，最容易被当成 flaky 忽略。 |
| **与 owner 语义耦合** | 可重入分支（同 owner）本来就不该受期限影响。旧实现把"可重入"和"锁空"揉进同一个 `||` 条件，导致无法在"锁空但要判期限"与"同 owner 直接放行"之间区分 —— 这正是顺序 bug 的结构性原因。 |

所以修的是**函数**，不是把 `nav_lock_unit` 的 `sleep(400)`/`sleep(60)` 差值拉大
（那只把语义 bug 留在生产里、并且让测试对调度抖动更敏感）。

## 3. 修法：三种情形分开，顺序与边界都明确

```js
let waitedOnce = false;
while (true) {
    if (_navOwner === owner) return grant();                  // ① 可重入：不受期限影响
    if (_navOwner === null) {
        if (!waitedOnce || Date.now() - t0 < waitMs) return grant();  // ② 锁空：首次立刻拿；等过之后先判期限
        return null;
    }
    if (Date.now() - t0 >= waitMs) return null;               // ③ 锁被占：到期返回 null
    await new Promise((r) => setTimeout(r, 100));
    waitedOnce = true;
}
```

对应施工单的四条要求：

| 要求 | 落点 |
|---|---|
| ① 首次尝试不受期限约束（`waitMs=0` 是"不等"不是"不许拿"） | `!waitedOnce` 分支直接 `grant()` |
| ② 每次等待之后的发放必须先判期限 | `waitedOnce === true` 时走 `Date.now() - t0 < waitMs` 才 grant |
| ③ 可重入不受期限影响 | 第一条 `if (_navOwner === owner) return grant()` |
| ④ 不动轮询间隔 100ms 与默认 `NAV_LOCK_WAIT_MS`；不改 Promise 队列 | 间隔与默认值一字未改，仍是 `setTimeout(r, 100)` 轮询 |

`waitedOnce` 只在**真正 sleep 过一轮之后**置真 —— 语义是"我已经让出过执行权，
现在的位置属于'等待后的重试'"，所以必须接受期限约束。

## 4. 验证（`node tmp/t29_acquire_nav_bounded_wait_probe.mjs`，15/15 通过）

| # | 用例 | 结果 |
|---|---|---|
| ① | 竞态：`waitMs=50`、持有者 60ms 释放 ⇒ **不再发放** | ✅ `got=null waited=107ms`（修前是 `got=lock waited=100ms`） |
| ① | 超调有界：`waited ≤ 150ms`（一个轮询周期内返回） | ✅ 107ms |
| ② | 锁空 + `waitMs=0` ⇒ 立刻拿到（"不等"≠"不许拿"） | ✅ `got=lock waited=0ms` |
| ③ | 锁空 + `waitMs=50` ⇒ 立刻拿到、`waited≈0` | ✅ `got=lock waited=0ms` |
| ④ | 同 owner 可重入 + `waitMs=0` ⇒ 立刻拿到；释放一层后外层仍持锁 | ✅ `waited=0ms`，`owner=REENTRANT` 仍在 |
| ⑤ | 有界等待：锁被占 + `waitMs=50` ⇒ `null` | ✅ `got=null waited=106ms` |
| ⑥ | 超时之后闸仍可用（修 bug 不能把闸锁死） | ✅ 超时返回 null，锁释放后能正常拿到 |
| ⑦ | 每个用例结束后闸都清空（无残留，证明 release/depth 没被我改坏） | ✅ 6/6 例均 `owner=null` |

`nav_lock_unit`（含 ⑤「两个无任务单的调用互斥」）：

```
第 1 次: 6/6 个用例通过
第 2 次: 6/6 个用例通过
第 3 次: 6/6 个用例通过
```

三次都有一条 `PASS ⑤ … B 等 331ms 后返回 null` —— **等满就返回 null**，正是修后的语义。

**回归哨兵**（`node tmp/t29_navlock_regression.mjs`，2/2、连跑 3 次稳定）：

```
PASS ★ 回归：超时后**不得**发放锁（修前这里是 got=lock waited≈100）  got=null waited=109ms
PASS 对照：锁空 + waitMs=0 仍立刻拿到（没有修过头）                  got=lock waited=0ms
```

这条哨兵是把 t28 的**问题复现脚本反过来**写的（原脚本断言"超时后能拿到锁"，
修好后会红 —— 留着会误导人以为锁坏了，故已删）。本仓有同类先例：
`tools/terrain_scan_preserve_unit.mjs` 也是靠"把修复反向拧回去看断言是否变红"来证明覆盖面。

全套：`node --check` ✅ / `npx eslint src/agent/library/nav_core.js` ✅ /
`node tools/unit_all.mjs` → **165/165 脚本通过，5 跳过**（exit 0）/
`lint_hard` 双 0 / `lint_ratchet` 未抬基线 / `test_codes` 6 PASS。

## 5. 影响面与兼容性

- **不改变正常路径的等待时长**：生产里 `goTo` 传的是
  `Math.min(NAV_LOCK_WAIT_MS, Math.max(1000, deadlineMs))`（≥1000ms），
  在期限内拿到锁的行为与以前逐字相同；变的只有"超时之后还发锁"这一个边界。
- **可重入语义不变**：同 owner 仍然立刻放行、且 `_navDepth` 计数/释放规则一字未改
  （第 ④ 例专门守"释放一层后外层仍持锁"）。
- **唯一的行为收紧**：真的等到期就返回 `null`（不再"捡漏"拿到锁）。
  若某处调用方**依赖**"超时后还能拿到锁"来干活，它现在会走到 `BLOCKED` 分支 ——
  这正是契约本来的意思；本仓 `acquireNav` 的直接调用方只有 `nav_lock_unit`（测试）
  与 `nav_core` 内部的 `goTo`/`withNav`，两者都是"等不到就该退让"的语义。

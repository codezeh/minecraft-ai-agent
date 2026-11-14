# 第 3 项：地形扫描失败传播到规划层（扫描失败必停）

owner: nav-scan（终验与证据：web-nav-finish）　｜　设计冻结于 [`00-修复计划.md`](00-修复计划.md) 第 3 项
状态：**实现已落地，本文为终验 + 证据**（含 1 处本轮引入的连带红点及其处置，见 §6）

## 1. 结论摘要

| 项 | 结果 |
|---|---|
| 扫描事务失败时，`walkTo` 还会不会拿旧地图规划 | **不会**：两处扫描都过 `scanOutcome`，失败即 `fail(TERRAIN_SCAN_FAILED)`，本轮不规划、不重扫 |
| 首扫失败 ⇒ 是否发起过规划 | **零次**（`walkTo` 返回 `TERRAIN_SCAN_FAILED`，事件列表 `events=[]`：没有 plan-fail、没有 plan3d） |
| 重扫失败 ⇒ 是否再规划一次 | **不会**（`plan-fail×1`，无第二个 `plan-fail`、无 `plan3d`；返回码是 `TERRAIN_SCAN_FAILED` 而不是旧代码的 `NO_DATA`） |
| `TERRAIN_SCAN_FAILED` 是否在 `contract.CODES` 里 | **在**（运行时注册，`fail()` 拿它不 throw；有断言守着） |
| `map_query.js` / `skills.js` 的 `scanSphere` 调用点 | **不再静默**：两处都把失败如实写进返回值/文本（§5） |
| `node tools/terrain_scan_fail_unit.mjs` | **18/18 通过**（exit 0） |
| `node tools/unit_all.mjs terrain` | **3/3 脚本通过**（exit 0；`test_terrain3d` 28 PASS / 0 FAIL） |
| `node tools/unit_all.mjs`（全量） | **159/160 通过，5 跳过，1 红**：`web_dist_manifest_unit`（本轮引入的产物漂移，见 §6.2；不是本项逻辑失败） |
| `node tools/test_codes.mjs` | **5 PASS / 0 FAIL**（本轮一度红，由我在 §6.1 修掉） |

## 2. 改了哪些文件

### 2.1 `mindcraft/src/agent/library/terrain3d.js`

1. 新增 `export const TERRAIN_SCAN_FAILED = 'TERRAIN_SCAN_FAILED'`。
2. **注册进 `contract.CODES`**（幂等一行）：

   ```js
   if (!CODES.includes(TERRAIN_SCAN_FAILED)) CODES.push(TERRAIN_SCAN_FAILED);
   ```

   为什么注册点在这里而不是 `contract.js`：本轮四个分项并行，`contract.js` 不在本项写权限内（多人同改会互相踩）。
   `CODES` 是普通数组（`contract.js:8`，未 `Object.freeze`），而 ESM 模块单例保证 `terrain3d.js` 的 push
   与 `executor.js` 里 `fail()` 读的是**同一个数组实例**；`executor.js` 静态 import `terrain3d.js`，
   模块求值先于任何 `walkTo` 调用 ⇒ **运行时一定先注册再使用**。
   有断言守着（§4 第 1、2 条）：`CODES.includes('TERRAIN_SCAN_FAILED')` 为真、`fail(TERRAIN_SCAN_FAILED)`
   返回失败结果而不是 throw。Lead 若愿意，把这一行搬进 `contract.js` 的 `CODES` 字面量即可（`includes` 守卫让它搬走后自动变空操作）。
3. 新增纯判据 `scanOutcome(res)` → `{ ok, code, reason }`：**只看 `error` 是否非空字符串**，不看 `cells`
   （扫到 0 个面是合法结果：头顶全空气 / 区块未加载，不能当故障）。
4. `scanSphere` 的 `catch` 分支保证 `error` **永远是非空字符串**：`String(e?.message ?? e ?? '').trim()`，
   空则回落成 `'扫描事务失败（底层未给出错误消息）'`。
   这一条是必要的补强 —— 旧写法 `error: e.message` 在 `throw 'disk full'` 之类非 Error 抛出时是
   `undefined`，失败会被判成成功，等于本项没修。
5. 文件头与 `scanSphere` 的 JSDoc 写明两种返回形状，要求调用方一律走 `scanOutcome`。

### 2.2 `mindcraft/src/agent/library/executor.js`

1. `walkTo` 第一处扫描（原 `const s = scanSphere(...); if (s.cells) onEvent(...)`）：

   ```js
   s = scanSphere(...)            // try 里
   } catch (e) { return fail(TERRAIN_SCAN_FAILED, ..., scanFailDiag(...)) }
   scans++;
   const oc = scanOutcome(s);
   if (!oc.ok) return fail(TERRAIN_SCAN_FAILED, `3D 扫描失败，本轮不规划（避免按旧地图走）：...`, scanFailDiag(...));
   ```

   旧代码的病灶：失败时 `cells=0` ⇒ `if (s.cells)` 恰好为假 ⇒ **连日志都不打**，然后照样 `plan3D`。

2. `walkTo` 第二处扫描（规划失败后的重扫，原 `catch { /* ignore */ }` 且完全不看返回值）：
   同样判 `scanOutcome(s2)`，失败即 `return fail(TERRAIN_SCAN_FAILED, ...)`，**不再二次规划**。

3. 新增 `scanFailDiag(rounds, scans, reason)`：四个失败出口的 `data` 形状统一为
   `{ rounds, scans, reason }`，`reason` 截断 60 字符（沿用本文件既有截断口径）。
   `rounds=0` 即"第一轮还没开始规划"。

### 2.3 `mindcraft/src/agent/library/map_query.js`

`mapSummary` 的 `!map refresh` 分支：失败时不再打「新增 0 个可站立面」（会被读成"扫过了，只是这里没东西"），
改为 `刚扫了半径 N 格的球：**扫描失败**（reason）—— 地图没有更新，下面的数据可能已经过时。`
返回结构不变（仍是那几行拼出来的文本）。

### 2.4 `mindcraft/src/agent/library/skills.js`

`surveyArea`：新增 `scanError` 字段（正常为 `null`，失败为错误消息）并进返回值；`summary` 文案在失败时
改成「本次扫描失败（…），地图未更新，上面是旧数据」；失败同时打一行 `console.log`。
**`ok` 仍是 `true`** —— 这个动作本身成功了（它给了一张图，只是可能是旧的），要不要因"图是旧的"停下由调用方按
`scanError` 决定，不在这一层替它决定。既有字段含义一个都没动。

### 2.5 `mindcraft/tools/terrain_scan_fail_unit.mjs`（新增）

`*_unit.mjs` 被 `tools/unit_all.mjs` 自动纳入。18 条断言覆盖：码注册、`fail()` 不 throw、`scanOutcome` 三态、
真数据库故障注入、首扫失败即停、重扫失败即停。

## 3. 故障注入方式：真 SQLite 触发器 `RAISE(ABORT)`，不是 stub

不 stub `scanSphere`，而是在临时目录建**真库**，装**真触发器**，让 `scanSphere` 里的 INSERT 被 SQLite 自己拒绝：

```sql
CREATE TRIGGER t_fail BEFORE INSERT ON surf
BEGIN SELECT RAISE(ABORT, 'injected-disk-failure'); END;
```

于是走的是和"磁盘满 / 库只读 / 约束冲突"**完全同一条路径**（同一个 `catch`、同一次 `ROLLBACK`）。

第二处扫描（规划失败后的重扫）用同一个触发器加开关：

```sql
CREATE TRIGGER ... WHEN (SELECT n FROM ctl) > 0 ...
```

第一轮扫描时 `n=0`（不触发），等 `walkTo` 发出 `plan-fail` 事件后把 `n` 置 1 ⇒ **只有第二次扫描会失败**。
用事件当开关而不是数 `blockAt` 次数：次数依赖半径/世界形状，等于测试自己再实现一遍逻辑，迟早与实现错位。

为什么不用"只读库文件"或"关连接"：Windows 上把 db 设只读会让 WAL/SHM 也失败、错误信息不稳定；
关连接只能造出"打开就失败"，命中不了**事务中途**失败（那才是要测的路径）。`RAISE(ABORT)` 精确、可重复、
错误消息可控，且确实是 SQLite 抛的。

## 4. 「扫描失败必停」靠哪条断言证明

**首扫失败 ⇒ 零次规划发起**，依据两条断言（缺一不可）：

```
PASS walkTo 首扫失败 ⇒ code=TERRAIN_SCAN_FAILED（不是 NO_PATH/NO_DATA） message="3D 扫描失败，本轮不规划（避免按旧地图走）：injected-disk-fai…"
PASS walkTo 首扫失败 ⇒ 一次规划都没发起（事件列表为空，旧地图没被使用） events=[]
```

`events=[]` 是关键字面：`walkTo` 的所有规划动作都会先 `onEvent`（`plan-fail` / `scan3d`），
所以"事件列表为空"= 一次 `plan3D` 都没走到。旧代码在这里会先吞掉扫描失败、再真的 `plan3D`，
至少冒出一个 `plan-fail` ⇒ 这条立刻红。另有 `PASS walkTo 首扫失败 ⇒ 库里那条旧地图原样不动` 佐证没写脏。

**重扫失败 ⇒ 不再二次规划**：

```
PASS 重扫失败 ⇒ code=TERRAIN_SCAN_FAILED（旧代码这里是 NO_DATA） message="规划失败后的重扫也失败（injected-disk-failure-rescan…"
PASS 这条用例确实走到了"规划失败 → 重扫"那段（事件里有 plan-fail）
PASS 重扫失败 ⇒ 不再发起第二次规划（没有第二个 plan-fail、没有 plan3d） plan-fail×1，无 plan3d
```

旧代码忽略重扫失败后会再规划一次，最终返回的是规划失败码 `NO_DATA`（不是 `TERRAIN_SCAN_FAILED`）⇒ 码不同，直接红。
中间那条 `事件里有 plan-fail` 是**反向守卫**：防止用例根本没走到"重扫"分支就假绿。

配套的判据层断言（保证上两条测的是真事）：

```
PASS scanSphere 触发真数据库错误 ⇒ 返回带 error、cells===0 error="injected-disk-failure"
PASS scanSphere 的失败结果 ⇒ scanOutcome 判 ok:false / TERRAIN_SCAN_FAILED
PASS 失败的事务已 ROLLBACK（库里一行都没写） cells=0
PASS 正常扫描（stone/air/water 混合）⇒ 无 error、cells>0、scanOutcome ok:true cells=135 columns=113
PASS 正常扫描确实写进了库（cells 与库内行数一致）
PASS scanOutcome 空/空白 error 与 null 入参都不算失败
```

最后一条是防"扫到 0 个面被误判成故障"（上空 / 未加载边缘的正常场景）。

## 5. 最小性复核：`map_query.js` / `skills.js` 还会不会静默

全仓 `src/` 里 `scanSphere` 的生产调用点**只有 4 处**（`bot_paths.js`、`path_3d.js` 里只是注释提及）：

| 调用点 | 修前 | 修后 | 结论 |
|---|---|---|---|
| `executor.js:1018`（首扫） | `if (s.cells)` ⇒ 失败连日志都不打，继续 plan3D | `scanOutcome` 判失败 ⇒ `fail(TERRAIN_SCAN_FAILED)` 且不规划 | 不再静默 |
| `executor.js:1077`（重扫） | `catch { /* ignore */ }` + 完全不看返回值 | `scanOutcome` 判失败 ⇒ `fail(...)` 且不二次规划 | 不再静默 |
| `map_query.js:55`（`mapSummary` refresh） | 失败打出「新增 0 个可站立面」 | 明确一行「**扫描失败**（原因）—— 地图没有更新」 | 不再静默 |
| `skills.js:5806`（`surveyArea`） | 失败只 `console.log`，返回值里看不出 | 新增 `scanError` + summary/日志都说明"地图未更新" | 不再静默 |

三处原始文件都只改**调用点周边**，没有改 `scanSphere` 的签名/统计语义，没有改别处失败码，没有引入新依赖。
`ok:true + scanError` 的取舍已在 §2.4 说明（这一层不替调用方决定"旧图要不要停下"）。

`TERRAIN_SCAN_FAILED` 的注册已核（§2.1），未改动任何既有码的语义。

## 6. `node tools/unit_all.mjs` 全量基线：红点判定

首次全量跑：**158/160 通过，5 跳过，2 红**（`test_codes`、`web_dist_manifest_unit`）。
逐条判定后修掉 1 条，剩 1 条交 Lead（不在本项可改文件内）。

### 6.1 `test_codes`：**本轮引入**（已修，绿）

```
FAIL  所有用到的错误码都已注册在 CODES 里  TERRAIN_SCAN_FAILED
        src\agent\library\executor.js
```

根因不是码没注册，而是 `tools/test_codes.mjs` 是**文本扫描**：正则 `/\bfail\(\s*'([A-Z_]+)'/g`
扫源码里带引号的 `fail('XXX')` 字面量。`executor.js` 的说明注释里写了
"现在：失败 ⇒ 立刻 return fail('TERRAIN_SCAN_FAILED')"，于是**注释**被当成未注册码误报。

修法（最小、只动我的文件）：把注释里的带引号字面量改成常量写法 `fail(TERRAIN_SCAN_FAILED)`，
并加一句说明提醒后来人别在注释里写那种形式。**没动 `test_codes.mjs`（禁改）、没动 `contract.js`（无写权限）、
没改任何码的语义。** 修后：

```
  PASS  CODES 是非空数组  41 个
  PASS  CODES 无重复  41/41
  PASS  CODES 全是大写加下划线
  扫到 26 个错误码，CODES 注册 41 个
  PASS  所有用到的错误码都已注册在 CODES 里
  PASS  fail() 对未注册 code 会 throw（不静默）
合计 5 PASS / 0 FAIL
```

诚实标注一个覆盖缺口：因为 `executor.js` 现在用的是**常量**而不是字面量，`test_codes` 的静态扫描**看不到**
`TERRAIN_SCAN_FAILED` 这个用法（扫描码数从 27 回落到 26）。所以它的注册保证靠两处运行期断言
（§4 的"已注册进 contract.CODES" + "`fail()` 不 throw"），不靠静态扫描。若将来把注册行从
`terrain3d.js` 搬进 `contract.js` 的 `CODES` 字面量，静态门禁也能一并看住。

### 6.2 `web_dist_manifest_unit`：本轮引入的**产物漂移**，但不在本项可改文件内（交 Lead）

```
FAIL 产物绑定的源码指纹与当前 web/src 一致（防"改了源码没重建"）
     清单=sha256:ce56f3380a26… 当前=sha256:033c8795c274…（40 个输入）
HAS FAILURES: 9 passed, 1 failed
```

**判定：是本轮引入的，但根因在第 2 项（web 侧），不是第 3 项逻辑失败。** 取证方式：把 `HEAD` 的 `web/`
树 `git archive` 到临时目录，按 `tools/web_dist_manifest_unit.mjs` / `scripts/release.ps1` 逐字同构的算法
复算指纹：

```
HEAD_web_fingerprint = sha256:ce56f3380a2600f614a0c07833d0af9cd5cd81707b4648b01b32251ac3fc9901
manifest             = sha256:ce56f3380a2600f614a0c07833d0af9cd5cd81707b4648b01b32251ac3fc9901
inputs = 39
```

即**改前这是绿的**（39 个输入，指纹逐字相同）。R7 第 2 项改了 `web/src/api/socket.ts`、
`web/src/views/SetupView.vue`，并新增 `web/src/api/ack-core.mjs`（输入数 39 → 40），指纹因此变化。

修法必须重建产物，属于发布接线：

```
cd web && npm ci && npm run build
node ../mindcraft/tools/sync_web_dist.mjs
```

它会写 `mindcraft/web-dist/**`，**不在本任务允许改动的文件清单内**，故我没有执行，交 Lead 在收尾提交前处理。
这条红点的语义是"改了 web 源码没重建产物"，不是"第 3 项扫描失败传播有问题"。

### 6.3 修完后的全量基线

```
  ❌ web_dist_manifest_unit  (exit 1)
  159/160 个脚本通过，5 个跳过
unit_all_exit=1
```

`test_codes` 已转绿；`terrain3d_unit`(4) / `terrain_scan_fail_unit`(18) / `test_terrain3d`(28) 全绿。
5 个跳过（`test_memory_cap` / `test_nav_opt` / `test_path3d` / `verify_y_semantics` 需真机数据，
`chest_withdraw_race_unit` 需测试服）与本项无关。

## 7. 原始输出

### 7.1 `cd mindcraft && node tools/terrain_scan_fail_unit.mjs`

```
故障注入方式：真 SQLite 触发器 RAISE(ABORT)（不是 stub scanSphere）
PASS TERRAIN_SCAN_FAILED 已注册进 contract.CODES code=TERRAIN_SCAN_FAILED
PASS fail(TERRAIN_SCAN_FAILED) 返回失败结果而不是抛异常 ok=false
PASS scanOutcome 成功形状 ⇒ ok:true 且 code/reason 为 null
PASS scanOutcome 失败形状 ⇒ ok:false / code / reason 原样带出 code=TERRAIN_SCAN_FAILED
PASS scanOutcome 空/空白 error 与 null 入参都不算失败
PASS scanSphere 触发真数据库错误 ⇒ 返回带 error、cells===0 error="injected-disk-failure"
PASS scanSphere 的失败结果 ⇒ scanOutcome 判 ok:false / TERRAIN_SCAN_FAILED
PASS 失败的事务已 ROLLBACK（库里一行都没写） cells=0
PASS 正常扫描（stone/air/water 混合）⇒ 无 error、cells>0、scanOutcome ok:true cells=135 columns=113
PASS 正常扫描确实写进了库（cells 与库内行数一致）
PASS walkTo 首扫失败 ⇒ code=TERRAIN_SCAN_FAILED（不是 NO_PATH/NO_DATA） message="3D 扫描失败，本轮不规划（避免按旧地图走）：injected-disk-fai…"
PASS walkTo 首扫失败 ⇒ 诊断数据带 rounds/scans/reason reason="injected-disk-failure"
PASS walkTo 首扫失败 ⇒ 一次规划都没发起（事件列表为空，旧地图没被使用） events=[]
PASS walkTo 首扫失败 ⇒ 库里那条旧地图原样不动
PASS 重扫失败 ⇒ code=TERRAIN_SCAN_FAILED（旧代码这里是 NO_DATA） message="规划失败后的重扫也失败（injected-disk-failure-rescan…"
PASS 重扫失败的消息说明"重扫也失败"，不是笼统的规划失败
PASS 这条用例确实走到了"规划失败 → 重扫"那段（事件里有 plan-fail）
PASS 重扫失败 ⇒ 不再发起第二次规划（没有第二个 plan-fail、没有 plan3d） plan-fail×1，无 plan3d
============================================
18/18 个用例通过
============================================
tsf_exit=0
```

### 7.2 `cd mindcraft && node tools/unit_all.mjs terrain`

```
=== 可穿过植物分类（第 6 组）===
  检查 15 种可穿过方块，误判 0 种
  PASS  可穿过的植物都不产生可站立面
  PASS  stone 仍是 SOLID
  PASS  grass_block 仍是 SOLID

合计 28 PASS / 0 FAIL

================ 离线单测总览 ================
  ✅ terrain3d_unit  (4 个用例)
  ✅ terrain_scan_fail_unit  (18 个用例)
  ✅ test_terrain3d  (28 个用例)
  3/3 个脚本通过
  ✓ 没有用例覆盖 stubs.blockAt（严格假件全量生效）
  （这些都不需要服务器；需要真机的另有 tools/atom_all.mjs）
============================================
unit_terrain_exit=0
```

## 8. 剩余风险 / 未验证

1. **`fail()` 的码注册依赖运行时 push**：`contract.CODES` 是可变数组，注册行在 `terrain3d.js` 顶层。
   若将来有人把 `terrain3d.js` 的导入改成动态/延迟（`await import`），或去掉那行 push，`fail()` 会立刻 throw。
   当前有 2 条运行期断言守着（§4），静态门禁看不到（§6.1）。建议搬进 `contract.js`。
2. **没有真机验证**：本项证据到"真 SQLite 故障 + 事件序列"为止。真实世界的"磁盘满 / 库被锁"时序
   （含 WAL 回放失败）未在本机复现，只证明了走同一个 `catch`/`ROLLBACK` 路径。
3. **`skills.surveyArea` 的 `ok:true + scanError`** 是刻意选择：调用方（提示词/上层技能）是否真的会读
   `scanError` 并停下，取决于各调用方；本项只保证"失败信息不再被丢掉"，不保证所有上层都据此停手。
4. **`scanOutcome` 不看 `cells`**：`scanSphere` 正常返回 0 个面**不算**失败。如果将来出现"扫到了但一个面都没写"
   的真实故障，它不会被这个判据抓住（当前认为这是合法结果，见 §2.1）。

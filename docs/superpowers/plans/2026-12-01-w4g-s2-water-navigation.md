# W4g S2 Water Navigation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` for independent tasks or `superpowers:executing-plans` for wave-level execution. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让主世界 S2（8 分钟内砍 8 个橡木）稳定通过，同时保持 W4g 已通过的隔离服、导航指纹和主世界 S3 不退化。

**Architecture:** 先把真实 S2 失败固定成可重复的隔离场景和 trace，再修 `planner` / `executor` / `act_swim` 的水岸边界；测试脚本负责选择可验证的场地和报告真实结果，绝不放宽 8/8 判据。

**Tech Stack:** Node.js ESM、mineflayer 4.39、mineflayer-pathfinder、node:sqlite、PowerShell 5.1、隔离服 E2E。

**Spec:** `docs/superpowers/plans/2026-11-30-w4-terrain-navigation.md`

## Global Constraints

- Node.js 必须 `>=22`；禁止新增第三方依赖。
- `planner.js` 保持纯函数：不读 SQLite、不碰 bot、不读文件。
- 所有主世界测试前必须先冷备并用 `verify-world-backup.ps1` 校验；测试后从该备份恢复。
- 不降低 S2 的 `8/8`、8 分钟时限；不放宽 S3 的 9 格核验。
- 隔离服测试只使用 `data/tmp/e2e/w4g`，不得触碰 `data/server` 真存档。
- 不新增 terrain/navigation HTTP/socket 事件。
- 每个任务独立提交；测试失败时保留现场，不带病进入主世界。

---

## File Structure

- `mindcraft/src/logic/navigation/planner.js` — 纯水面/水下候选和动作代价。
- `mindcraft/src/agent/library/executor.js` — `execStep`/`walkTo` 的数据库与 bot 适配层。
- `mindcraft/src/agent/library/act_swim.js` — 单步入水、浮出水面和岸边过渡。
- `mindcraft/tools/w4g_swim_bank_live.mjs` — 新增隔离服水岸回归。
- `mindcraft/tools/test_real_terrain.mjs` 内的 S2 `onEvent`/JSONL trace；无独立 trace 脚本。
- `mindcraft/tools/test_real_terrain.mjs` — 主世界 S2/S3 验收与场地选择。
- `scripts/e2e.ps1` — 将水岸回归接入 `w4g` 隔离场景。
- `mindcraft/tools/navigation_core_unit.mjs`、`mindcraft/tools/exec_landing_unit.mjs` — 纯逻辑回归。

---

## Task 1: 固定深水连续 swim 失败样本（隔离服）

**Files:**
- Create: `mindcraft/tools/w4g_swim_bank_live.mjs`
- Modify: `scripts/e2e.ps1`（在 `Invoke-W4gScenario` 中运行新脚本）
- Test: `mindcraft/tools/w4g_swim_bank_live.mjs`

**Interfaces:**
- Consumes: `rentArena`, `fillSafe`, `tpSafe` from `tools/arena.mjs`; `swimStep` from `act_swim.js`; RCON port 25576.
- Produces: 齐平单步诊断 + 6 宽 × 4 深连续跨河断言；任一步失败即非零退出。

- [x] **Step 1: 保留齐平单步诊断**

用 `rentArena(RC, 'actions', { halfSize: 16, y0: -64, y1: 64, groundY: -65 })` 验证岸与水面都在 y=-61、脚位 y=-60 的单步入水。现场已证明这点本来会 PASS，只作诊断，不是失败样本。

- [x] **Step 2: 固定真实连续跨水失败**

用 `bench_deepwater` 同几何（6 宽 × 4 深）从西岸连续调用 `swimStep` 跨 6 个水格，逐步记录 `code/cost/from/to/inCell/message`。当前实现应在第 3 步附近出现 `TIMEOUT inCell=false`，并暴露横向弹射/越格；不能把重规划后最终到岸当成功。

- [x] **Step 3: 验证 RED**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e.ps1 -Scenario w4g -KeepRun
```

Expected: 新脚本退出码 1，至少一条 `B swimStep 跨河 ... FAIL`。

- [x] **Step 4: 提交测试 fixture（不修生产代码）**

```powershell
git add mindcraft/tools/w4g_swim_bank_live.mjs scripts/e2e.ps1
git commit -m "test(w4g): reproduce mid-water swim timeout"
```

---
## Task 2: 修连续 swim 的越格/弹射和到位判据

**Files:**
- Modify: `mindcraft/src/agent/library/act_swim.js`
- Test: `mindcraft/tools/w4g_swim_bank_live.mjs`
- Test: `mindcraft/tools/test_tunnel.mjs`
- Test: `mindcraft/tools/navigation_core_unit.mjs`、`mindcraft/tools/exec_landing_unit.mjs`（仅在动作契约受影响时）

**Interfaces:**
- Consumes: `swimStep(bot, cell, { timeoutMs }) -> ActionResult`。
- Produces: 连续水格可逐步进入目标格；失败仍必须是 `TIMEOUT`/`NO_TARGET`/`INTERRUPTED`，不能伪造成功。

- [x] **Step 1: 先确认 RED 与失败轨迹**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e.ps1 -Scenario w4g -KeepRun
```

记录连续跨河第 3 步的 `from/to/inCell/cost`。当前现场显示 `forward+jump` 会在水中从 `x≈5998` 弹射到 `x≈6025`，越过目标整条河，不能在超时后仍按“到过附近”报成功。

- [x] **Step 2: 实现有界游泳控制**

在 `swimStep` 内修复，不交给 pathfinder，不放宽 `SWIM_ARRIVE_XZ`：
- 只有水平真正进入目标格且 `headAboveWater` 成立才算成功；\n- planner `diag=true` 会产生对角 `swim` 步，动作必须接受同格/8 邻域，不能把合法对角步拒成 `NO_TARGET`；
- 一旦越过目标格/开始远距离漂移，必须及时释放前进键并停止继续加速；
- 允许有界的修正接近，但 8 秒内不能把角色送到河外数十格；
- 保留 `TIMEOUT`/`NO_TARGET`/`INTERRUPTED` 的真实失败语义。

禁止只把 timeout 调大、降低到位阈值或把“最终重规划到岸”当成功。

- [x] **Step 3: 跑水岸与已有水面回归**

```powershell
node tools/w4g_swim_bank_live.mjs
node tools/test_tunnel.mjs
node tools/test_climb.mjs
node tools/navigation_core_unit.mjs
```

Expected:
- 水岸连续跨河：0 FAIL；
- tunnel：41/41 或更多，水面路径仍不潜底；
- climb：21/21；
- navigation_core_unit：16/16 或更多。

- [x] **Step 4: 跑隔离 w4g**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e.ps1 -Scenario w4g -KeepRun
```

Expected: 新水岸脚本全 PASS，deepwater 仍 ≥9/10 且 swim 分支真实执行，无 pillar/clear-feet 回退。

- [x] **Step 5: 提交**

```powershell
git add mindcraft/src/agent/library/act_swim.js mindcraft/tools/w4g_swim_bank_live.mjs
git commit -m "fix(w4g): bound continuous swim steps"
```

---
## Task 3: 固定主世界 S2 失败 trace 和可达目标数量

**Files:**
- Modify: `mindcraft/tools/test_real_terrain.mjs`
- Create: `data/tmp/w4g-s2-trace.jsonl`（运行时产物；若需要保留多次现场，可在文件名后追加时间戳）
- Test: `mindcraft/tools/test_real_terrain.mjs`

**Interfaces:**
- `collect(bot, 'oak_log', 8, { mapDir, deadlineMs, onEvent })`
- trace event fields: `type`, `pos`, `code`, `count`, `want`, `message`, `at`

- [x] **Step 1: 给 S2 加 trace，不改变判据**

在 `test_real_terrain.mjs` 中加入：

```js
const traceFile = process.env.W4G_S2_TRACE
    || join(process.cwd(), 'data', 'tmp', `w4g-s2-trace-${Date.now()}.jsonl`);
const trace = [];
const onEvent = (e) => {
    const row = { at: Date.now(), ...e };
    trace.push(row);
    console.log(`[s2-trace] ${JSON.stringify(row)}`);
};
```

把 `collect` 调用改为：

```js
const r2 = await collect(bot, 'oak_log', 8, {
    deadlineMs: 8 * 60 * 1000,
    mapDir,
    onEvent,
});
```

在 S2 结束处写 trace：

```js
writeFileSync(traceFile, trace.map((e) => JSON.stringify(e)).join('\n') + '\n');
console.log(`[s2] trace=${traceFile}`);
```

- [x] **Step 2: 运行主世界 S2 trace（必须已冷备）**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/backup-world.ps1 -OutDir data/backups/w4g-pre
$backup = (Get-ChildItem data\backups\w4g-final -Directory -Filter 'world-*' | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName; powershell -NoProfile -ExecutionPolicy Bypass -File scripts/verify-world-backup.ps1 -BackupDir $backup
$env:MC_SERVER_DIR='E:\我的世界ai\data\server'; $env:RCON_PORT='25575'
node tools/test_real_terrain.mjs
```

Expected: S2 仍可能 FAIL；trace 中必须能看到失败发生的 `type`、`pos`、`code` 和 `message`，而不是只有一行 TIMEOUT。

- [x] **Step 3: 记录并判断根因**

将 trace 中的失败分为两类：

```text
A. swimStep TIMEOUT / inCell=false
   -> 进入 Task 2 的水岸入口修复；若 Task 2 已通过，追加具体坐标和 y 差。

B. NO_TARGET / 目标不可达
   -> 检查 findBlocks 半径与 surveyArea(32) 的覆盖范围；进入 Task 4。
```

若 trace 中出现其他 `code`，停止并更新本计划；不要用放宽 deadline 或修改 S2 判据绕过。

- [x] **Step 4: 提交 trace 改动**

```powershell
git add mindcraft/tools/test_real_terrain.mjs
git commit -m "test(w4g): trace real-world S2 collection failures"
```

---

## Task 4: 对齐 S2 扫描范围和可达目标

**Files:**
- Modify: `mindcraft/tools/test_real_terrain.mjs`
- Test: `mindcraft/tools/test_real_terrain.mjs`
- Docs: `docs/superpowers/plans/2026-12-01-w4g-s2-water-navigation.md`

**Interfaces:**
- `surveyArea(bot, 32)` 的覆盖范围必须与 `collect` 的目标搜索范围一致。
- 不允许把 `collect` 的 radius 放大到没有地图数据的区域。

- [x] **Step 1: 在测试中先数目标，再 collection**

在 `surveyArea` 后加入：

```js
const targetCount = findBlocks(bot, 'oak_log', 32, 400).length;
check('S2 场地：32 格内至少 8 个橡木目标', targetCount >= 8, `count=${targetCount}`);
```

若不足 8，依次用 `ANCHORS` 里的锚点通过 RCON `tp probe x y z` 移动探针并重扫；不随机选点，不临时生成树。

- [x] **Step 2: 如果 32 格内不足 8 个目标，显式失败**

```js
if (targetCount < 8) {
    check('S2 场地：可达目标不足，停止', false, `count=${targetCount}`);
    bot.quit();
    process.exit(1);
}
```

Expected: 现场明确说“场地不满足 8 个可达目标”，而不是把超时伪装成导航回归。

- [x] **Step 3: 重新跑 S2**

```powershell
node tools/test_real_terrain.mjs
```

Expected: S2 8/8 且 `r2.ok === true`；若仍失败，保留 trace 并回到 Task 2/3 的具体失败坐标。

- [x] **Step 4: 提交**

```powershell
git add mindcraft/tools/test_real_terrain.mjs
git commit -m "test(w4g): require eight reachable trees before S2"
```

---

## Task 5: 稳定主世界 S3 受控平台

**Files:**
- Modify: `mindcraft/tools/test_real_terrain.mjs`
- Test: `mindcraft/tools/test_real_terrain.mjs`

**Interfaces:**
- S3 scene: center = bot position + (2, 0, 2)；5×5 清空；3×3 地板核验；`placePlatform` 9/9。

- [x] **Step 1: 使用 5×5 清空并核验地面**

将 S3 的 RCON fill 改为：

```js
await RC(`fill ${spot.x - 2} ${spot.y} ${spot.z - 2} ${spot.x + 2} ${spot.y + 2} ${spot.z + 2} air`);
await RC(`fill ${spot.x - 2} ${spot.y - 1} ${spot.z - 2} ${spot.x + 2} ${spot.y - 1} ${spot.z + 2} grass_block`);
```

保留 3×3 的放置核验和 `placePlatform` 的 9 格判据；空中读数只作诊断，不作为失败判据。

- [x] **Step 2: 运行 S3**

```powershell
node tools/test_real_terrain.mjs
```

Expected: `S3 场地：... floor=9/9` 和 `S3 主世界 3×3 平台（9 格核验）` 都 PASS。

- [x] **Step 3: 提交**

```powershell
git add mindcraft/tools/test_real_terrain.mjs
git commit -m "test(w4g): stabilize main-world S3 platform setup"
```

---

## Task 6: 全量验收与主世界收尾

**Files:**
- Verify: `mindcraft/tools/unit_all.mjs`
- Verify: `scripts/e2e.ps1`
- Update: `docs/superpowers/plans/2026-11-30-w4-terrain-navigation.md`
- Update: `compat.lock.json`

- [x] **Step 1: 跑隔离服和离线门禁**

实际结果：

```text
unit_all: 212/212 scripts, 5 skipped
npm run gate: PASS
npm run lint:tools: PASS
e2e w4g: 44/44 PASS
e2e firstnight: 55/55 PASS
```

- [x] **Step 2: 主世界冷备、S2/S3、恢复**

实际使用冷备 `data/backups/w4g-final-live/world-20261201-201004`，verify **153/153**。主世界最终：

```text
S2: 8/8, 204.9s, PASS
S3: 9/9, PASS
trace: data/tmp/w4g-s2-final-trace.jsonl (191 rows)
```

测试后优雅停服并从该冷备恢复 world / world_nether / world_the_end；确认 0 java、25565/25575 无监听、probe 不在 ops/whitelist。

- [x] **Step 3: 只有 S2/S3 全绿才更新 W4g 状态**

已将 `docs/superpowers/plans/2026-11-30-w4-terrain-navigation.md` 的 W4g 勾为完成，并写入最终证据：S2 8/8（8 分钟）、S3 9/9、request-terrain 55/55、w4g 44/44。

- [x] **Step 4: stamp、提交、推送**

`compat.lock.json` 已按 child `a4bd2d8` stamp，`compat-lock --verify` 通过。已推送：

```text
child:  a4bd2d8  mine/codex/p1-board-contract
parent: 6bab2c9  origin/codex/p1-board-contract-panel
```

本勾选为推送后的 docs-only 收尾提交。
## Self-Review

- 覆盖性：Task 1 固定水岸，Task 2 修水岸，Task 3 记录 S2 trace，Task 4 对齐可达目标，Task 5 稳定 S3，Task 6 全量验收。
- 判据：S2 仍为 8/8、480s；没有用放宽 deadline 或改用超平坦场景替代主世界。
- 安全：主世界每一步都先冷备、校验、恢复；隔离服不碰真存档。
- 回滚：每个任务独立提交；Task 1/3 只改测试，Task 2/4/5 可单独 revert。
- 类型一致：统一使用 `ActionResult`、`collect({mapDir,onEvent})`、`swimStep(bot, cell, {timeoutMs})`。
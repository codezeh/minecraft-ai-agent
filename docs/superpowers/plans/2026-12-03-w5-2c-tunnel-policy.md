# W5.2c Tunnel Policy / Adapter Split Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 `atom_tunnel.js` 中的安全区几何、单步安全检查、干燥爬升列选择迁入 `src/logic/atoms/tunnel_policy.js`，保留真实 dig/move/jump 副作用。

**Architecture:** logic 接收 plain `from/dir/zone/readBlock` snapshot 并返回 plain decision；agent adapter 用 `bot.blockAt` 构建只读 `readBlock`，继续执行 `digBlock`、`moveToXZ`、`holdKey` 等真实动作。`tunnelStep` 的执行顺序和错误码不变。

**Tech Stack:** Node.js ESM、现有 `test_tunnel.mjs`/fake bot、ESLint、PowerShell；不新增第三方依赖。

**Spec:** `docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md` §W5.2；`docs/arch/00-分层设计.md`；`docs/adr/ADR-0002-后端分层与service双形态.md`

## Global Constraints

- 不改变 `skills.*` 导出名、`getSkillDocs()` 名称集合、18 个 composite manifest 的 `name/params/timeoutMs/codes`。
- `logic/atoms` 不得 import agent/controller/mineflayer/vec3/settings/文件/SQLite。
- logic 只接收 plain object + 注入的只读 `readBlock` 回调；不得持有 bot。
- 不放第二套 `ActionResult`/错误码；logic 返回 plain decision，agent 继续用 `ok`/`fail`。
- W5.2 按 atom 组独立提交；本计划只做 tunnel，不顺手迁 wait。
- `tunnelStep` 的真实挖/走/跳顺序不能改变。

---

## File Structure

- Create: `mindcraft/src/logic/atoms/tunnel_policy.js` — 纯安全区、单步检查、干燥列策略。
- Modify: `mindcraft/src/agent/library/atom_tunnel.js` — 只改 policy wrapper；`tunnelStep` 副作用保留。
- Create: `mindcraft/tools/tunnel_policy_unit.mjs` — baseline、snapshot、adapter parity。
- Modify: `docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md` — W5.2c 状态。
- Modify: `compat.lock.json` — child 变更后重新 stamp。

---

### Task 1: 冻结现有 tunnel 判定

**Files:**
- Create: `mindcraft/tools/tunnel_policy_unit.mjs`
- Test: `mindcraft/tools/tunnel_policy_unit.mjs`

**Interfaces:**
- Consumes: `computeSafeZone(bot, opts)`, `inSafeZone(zone,pos)`, `checkStep(bot,dir,opts)`, `findDryClimbColumn(bot,target,opts)` from `atom_tunnel.js`.
- Produces: baseline expectations for zone boundaries, safe air/dig steps, `NO_DATA`, `OUT_OF_ZONE`, `LIQUID_RISK`, `NO_FLOOR`, `allowFall`, and dry-column filtering/sorting.

- [ ] **Step 1: 用 fake bot/world 写 baseline**

使用 `makeFakeBot`/`worldOf` 构造最小世界。至少覆盖：

```js
const zone = computeSafeZone(bot, { radius: 3, up: 2, down: 2 });
check('中心在内', inSafeZone(zone, { x: 0, y: 64, z: 0 }));
check('边界在内', inSafeZone(zone, { x: 3, y: 66, z: 3 }));
check('x 出界', !inSafeZone(zone, { x: 4, y: 64, z: 0 }));
check('y 出界', !inSafeZone(zone, { x: 0, y: 67, z: 0 }));
```

`checkStep` 必须覆盖：
- 前方脚/头是 air、落点下方 stone -> `ok`；
- 前方脚/头需要挖且下方实心 -> `ok` 且 `dig.length > 0`；
- 目标未加载 -> `NO_DATA`；
- 目标在 zone 外 -> `OUT_OF_ZONE`；
- 邻格 water/lava -> `LIQUID_RISK`；
- 落点下方 air 且 `allowFall=false` -> `NO_FLOOR`；
- 向上挖时脚下无支撑 -> `NO_FLOOR`；
- `findDryClimbColumn` 过滤水柱/未知列，并按 `score` 排序。

不要测试 `tunnelStep` 的异步副作用；Task 3 再用现有 `test_tunnel` 回归。

- [ ] **Step 2: 运行 baseline**

```powershell
cd E:\我的世界ai\mindcraft
node tools/tunnel_policy_unit.mjs
```

Expected: baseline 全通过；若与当前行为不一致，记录 finding，不修生产代码。

- [ ] **Step 3: 提交 fixture**

```powershell
git add mindcraft/tools/tunnel_policy_unit.mjs
git commit -m "test(w5): freeze tunnel policy baseline"
```

---

### Task 2: 实现纯 tunnel policy

**Files:**
- Create: `mindcraft/src/logic/atoms/tunnel_policy.js`
- Test: `mindcraft/tools/tunnel_policy_unit.mjs`

**Interfaces:**
- `computeSafeZoneFromCenter(center, opts)`
- `inSafeZone(zone, pos)`
- `checkTunnelStep({ from, dir, zone, allowFall, readBlock })`
- `findDryClimbColumnFrom({ from, target, radius, upTo, readBlock })`
- `readBlock(x,y,z) -> {name,diggable?}|null`
- logic 可 import `./dig_policy.js` 的 `isDiggableSnapshot`，不得 import agent。

- [ ] **Step 1: 写 pure tests**

同时导入 adapter 和 pure 模块，对同一 fake world 比较：

- zone bounds；
- every `checkStep` baseline result (`ok`, `code`, `why`, `dig`, `to`, `floor`)；
- dry-column candidate list;
- `OUT_OF_ZONE`/`NO_DATA`/`BLOCKED`/`NO_TOOL`/`TOO_MUCH`/`NO_FLOOR`/`LIQUID_RISK` 的原因不变。

- [ ] **Step 2: 运行确认失败**

```powershell
node tools/tunnel_policy_unit.mjs
```

Expected: FAIL because `tunnel_policy.js` does not exist.

- [ ] **Step 3: 实现纯 policy**

将现有常量与判定搬入 logic，保持如下语义：

```js
const AIRISH = new Set(['air', 'cave_air', 'void_air']);
const FORBIDDEN = /^(bedrock|water|lava|barrier|command_block|end_portal|end_portal_frame|nether_portal|obsidian|crying_obsidian|reinforced_deepslate)$/;
const LIQUID = /^(water|lava|bubble_column|kelp|kelp_plant|seagrass|tall_seagrass)$/;
const MAX_DIG_PER_STEP = 3;
```

`checkTunnelStep` 必须按现有顺序检查：zone、脚/头方块可读、可挖性、`MAX_DIG_PER_STEP`、向上挖的当前桩、目标下方地板、液体四邻/上方。`findDryClimbColumnFrom` 保持现有水/地板/未知过滤和 `score = dToTarget + dToMe * 0.5` 排序。

logic 不得调用 bot，不得读文件/SQLite，只调用注入的 `readBlock`。

- [ ] **Step 4: 运行 pure tests**

```powershell
node tools/tunnel_policy_unit.mjs
```

Expected: pure cases PASS。

- [ ] **Step 5: 提交纯 policy**

```powershell
git add mindcraft/src/logic/atoms/tunnel_policy.js mindcraft/tools/tunnel_policy_unit.mjs
git commit -m "refactor(w5): extract pure tunnel policy"
```

---

### Task 3: 将 `atom_tunnel` 切成 adapter

**Files:**
- Modify: `mindcraft/src/agent/library/atom_tunnel.js`
- Test: `mindcraft/tools/tunnel_policy_unit.mjs`
- Test: `mindcraft/tools/test_tunnel.mjs`
- Test: `mindcraft/tools/step_runner_unit.mjs`

**Interfaces:**
- `computeSafeZone(bot, opts)` remains exported and delegates to `computeSafeZoneFromCenter(bot.entity.position, opts)`.
- `inSafeZone` remains exported.
- `checkStep(bot, dir, opts)` delegates to `checkTunnelStep` with `readBlock(x,y,z) => blockAt(bot,{x,y,z})`.
- `findDryClimbColumn(bot,target,opts)` delegates with the same adapter.
- `tunnelStep` code/error/event order remains unchanged.

- [ ] **Step 1: 加 adapter parity**

用 fake bot 的 `computeSafeZone/checkStep` 结果与 pure `from/readBlock` 结果逐字段比较；再加一个 fake `readBlock` 抛错/未知情况，确认 adapter 仍返回 `NO_DATA`，不抛到上层。

- [ ] **Step 2: 运行确认 adapter parity 失败**

```powershell
node tools/tunnel_policy_unit.mjs
```

Expected: adapter 尚未接 policy，parity FAIL。

- [ ] **Step 3: 修改 `atom_tunnel.js` 最小 adapter**

保留 `tunnelStep` 的 dig/move/jump 副作用和事件顺序。只把：
- `computeSafeZone`
- `inSafeZone`
- `checkStep`
- `findDryClimbColumn`

改成薄 wrapper。不要改 `tunnelStep` 的返回值、事件名、sleep、`moveToXZ`、`holdKey`、`releaseAll`。

- [ ] **Step 4: 跑 focused tests**

```powershell
node tools/tunnel_policy_unit.mjs
node tools/test_tunnel.mjs
node tools/test_climb.mjs
node tools/step_runner_unit.mjs
```

Expected: all PASS; `test_tunnel` still 41/41 or higher; no real movement order change.

- [ ] **Step 5: 提交 adapter**

```powershell
git add mindcraft/src/agent/library/atom_tunnel.js mindcraft/tools/tunnel_policy_unit.mjs
git commit -m "refactor(w5): make tunnel policy an agent adapter"
```

---

### Task 4: W5.2c 门禁与交接

**Files:**
- Modify: `docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md`
- Verify: `mindcraft/tools/unit_all.mjs`
- Verify: `mindcraft/tools/skills_import_graph_unit.mjs`
- Update: `compat.lock.json`

- [ ] **Step 1: 跑 focused/full gates**

```powershell
cd E:\我的世界ai\mindcraft
node tools/tunnel_policy_unit.mjs
node tools/test_tunnel.mjs
node tools/test_climb.mjs
node tools/step_runner_unit.mjs
node tools/skills_atom_parity_unit.mjs
node tools/skills_import_graph_unit.mjs
node tools/unit_all.mjs
npm run gate
npm run lint:tools
```

Expected: focused all green; unit_all >=214/214 + 5 skipped; gate/lint pass; logic no forbidden imports; W5.2 still incomplete because wait pending.

- [ ] **Step 2: 更新 W5 状态**

在 master plan 记录 W5.2c tunnel policy 完成，W5.2d wait policy 为下一项，整体 W5.2 未完成。写明 `atom_tunnel.js` remains adapter and `tunnelStep` side effects unchanged.

- [ ] **Step 3: docs/compat 提交**

```powershell
git add docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md docs/superpowers/plans/2026-12-03-w5-2c-tunnel-policy.md
git commit -m "docs(w5): record tunnel policy slice"
node scripts/compat-lock.mjs --stamp
git add compat.lock.json
git commit -m "chore(compat): stamp W5.2c tunnel policy"
node scripts/compat-lock.mjs --verify
```

---

## Self-Review

- 覆盖性：只做 tunnel；wait 留给 W5.2d。
- 边界：logic 只接收 plain `from/dir/zone/readBlock`；真实动作全留 agent。
- 回归：安全区边界、dig/no-data/out-of-zone/liquid/no-floor、allowFall、dry-column 排序均覆盖。
- 安全：不新增依赖、不改 skills API/catalog/manifest、不触碰主世界；`tunnelStep` 错误码/事件顺序不变。
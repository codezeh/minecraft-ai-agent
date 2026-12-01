# W5.2a Dig Policy / Adapter Split Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 `act_dig.js` 中的纯挖掘判定（可挖性、工具可用性、三态 inventory 结果）迁入 `src/logic/atoms/dig_policy.js`，保留 bot-bound 探测、输入和 ActionResult wrapper。

**Architecture:** `logic/atoms/dig_policy.js` 只接收 plain snapshot，返回 `{can, why}` 决策；`act_dig.js` 负责读取 `bot.inventory`、`bot.health`、方块 `canHarvest` 和 registry，再调用 policy。`digBlock` 的装备、挖掘、等待和错误码映射继续留在 agent。

**Tech Stack:** Node.js ESM、现有 `makeFakeBot`/`realRegistry` 测试夹具、ESLint、PowerShell；不新增第三方依赖。

**Spec:** `docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md` §W5.2；`docs/arch/00-分层设计.md`；`docs/adr/ADR-0002-后端分层与service双形态.md`

## Global Constraints

- 不改变 `skills.*` 导出名、`getSkillDocs()` 名称集合、18 个 composite manifest 的 `name/params/timeoutMs/codes`。
- `logic/atoms` 不得 import `agent/**`、`mindcraft/**`、`controller/**`、mineflayer、vec3、settings、文件或 SQLite。
- 纯 logic 只接收 plain object/array/Map；bot、方块方法、registry 读取都在 agent adapter。
- 不放进第二套 `ActionResult` 或错误码；logic 返回 plain decision，agent 继续用 `ok`/`fail` 和既有码。
- W5.2 按 atom 组独立提交；本计划只做 `dig`，不顺手迁 `attack`/`tunnel`/`wait`。
- 真机未验证不得把 W5.2 整体标记完成。

---

## File Structure

- Create: `mindcraft/src/logic/atoms/dig_policy.js` — 纯挖掘判定。
- Modify: `mindcraft/src/agent/library/act_dig.js` — 只改 `isDiggable`/`canDigReason` 的 adapter；保留 `digBlock` 全部副作用。
- Create: `mindcraft/tools/atom_dig_policy_unit.mjs` — snapshot 单测和 agent parity。
- Modify: `docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md` — W5.2a 状态与证据。

---

### Task 1: 冻结现有 dig 判定行为

**Files:**
- Create: `mindcraft/tools/atom_dig_policy_unit.mjs`
- Test: `mindcraft/tools/atom_dig_policy_unit.mjs`

**Interfaces:**
- Consumes: `isDiggable(block)`、`canDigReason(bot, block)` from `src/agent/library/act_dig.js`.
- Produces: baseline assertions for `{can, why}` cases; no production changes.

- [ ] **Step 1: 写失败样本**

使用 `tools/fixtures/fake_bot.mjs` 的 `makeFakeBot`/`realRegistry`，覆盖以下断言：

```js
const cases = [
    { name: 'null', block: null, why: 'no-target' },
    { name: 'air', block: { name: 'air' }, why: 'not-diggable' },
    { name: 'bedrock', block: { name: 'bedrock', diggable: false }, why: 'not-diggable' },
    { name: 'oak_log bare hand', block: { name: 'oak_log', diggable: true }, why: 'ok' },
    { name: 'stone no readable inv', block: { name: 'stone', diggable: true, harvestTools: { 1: true } }, unreadable: true, why: 'unreadable' },
    { name: 'worn pickaxe', block: { name: 'stone', diggable: true, harvestTools: { 1: true } }, item: { name: 'iron_pickaxe', type: 1, maxDurability: 250, durabilityUsed: 249 }, why: 'no-tool' },
    { name: 'wrong tool', block: { name: 'stone', diggable: true, harvestTools: { 1: true } }, item: { name: 'iron_shovel', type: 2, maxDurability: 250, durabilityUsed: 0 }, why: 'no-tool' },
    { name: 'correct tool', block: { name: 'stone', diggable: true, harvestTools: { 1: true } }, item: { name: 'iron_pickaxe', type: 1, maxDurability: 250, durabilityUsed: 0 }, why: 'ok' },
];
```

测试必须直接调用当前 `canDigReason`，不能只检查源码字符串。`oak_log` 的徒手可挖用例必须保留，防止 t56 回归。

- [ ] **Step 2: 运行并确认基线**

```powershell
cd E:\我的世界ai\mindcraft
node tools/atom_dig_policy_unit.mjs
```

Expected: baseline 用例全部通过；若当前实现已有不一致，先记录为 baseline finding，不修改生产代码。

- [ ] **Step 3: 提交测试 fixture**

```powershell
git add mindcraft/tools/atom_dig_policy_unit.mjs
git commit -m "test(w5): freeze dig policy baseline"
```

---

### Task 2: 实现纯 dig policy

**Files:**
- Create: `mindcraft/src/logic/atoms/dig_policy.js`
- Test: `mindcraft/tools/atom_dig_policy_unit.mjs`

**Interfaces:**
- Produces: `isDiggableSnapshot(block)` and `canDigFromSnapshot({block, health, inventoryReadable, items})`.
- `items` entries are plain objects: `{name, type, maxDurability, durabilityUsed, harvestable}`.
- Returns plain `{can:boolean, why:'ok'|'no-tool'|'unreadable'|'not-diggable'|'no-target'}`.

- [ ] **Step 1: 写纯函数测试**

在 `atom_dig_policy_unit.mjs` 中导入：

```js
import { isDiggableSnapshot, canDigFromSnapshot } from '../src/logic/atoms/dig_policy.js';
```

断言纯函数与 Task 1 的 agent baseline 对同一 snapshot 给出相同 `{can, why}`，并额外断言：

- `inventoryReadable=false` 时，需要工具的方块返回 `unreadable`；
- `health<=0` 时返回 `unreadable`；
- `harvestable` 不存在的物品不能算工具；
- 耐久剩余 `<=2` 的工具不能算工具。

- [ ] **Step 2: 运行确认纯函数测试失败**

```powershell
node tools/atom_dig_policy_unit.mjs
```

Expected: FAIL，原因是 `dig_policy.js` 尚不存在。

- [ ] **Step 3: 写最小实现**

```js
const UNDIGGABLE = new Set(['bedrock', 'water', 'lava', 'air', 'cave_air', 'void_air']);

export function isDiggableSnapshot(block) {
    if (!block) return false;
    const name = String(block.name ?? '');
    if (UNDIGGABLE.has(name)) return false;
    if (name.endsWith('_water') || name.endsWith('_lava')) return false;
    return block.diggable !== false;
}

export function canDigFromSnapshot(snapshot = {}) {
    const { block = null, health = 20, inventoryReadable = false, items = [] } = snapshot;
    if (!block) return { can: false, why: 'no-target' };
    if (!isDiggableSnapshot(block)) return { can: false, why: 'not-diggable' };
    const ht = block.harvestTools;
    if (ht == null || (typeof ht === 'object' && Object.keys(ht).length === 0)) {
        return { can: true, why: 'ok' };
    }
    if (!inventoryReadable || Number(health) <= 0) return { can: false, why: 'unreadable' };
    for (const item of items) {
        if (!item?.name) continue;
        const max = item.maxDurability ?? 0;
        const used = item.durabilityUsed ?? 0;
        if (max && !(max - used > 2)) continue;
        if (item.harvestable === true) return { can: true, why: 'ok' };
    }
    return { can: false, why: 'no-tool' };
}
```

不要在 logic 文件里 import `contract.js`、`act_dig.js`、mineflayer 或任何 agent 路径。

- [ ] **Step 4: 运行纯函数测试**

```powershell
node tools/atom_dig_policy_unit.mjs
```

Expected: pure snapshot cases PASS；未接 adapter 的 parity 用例仍可以先单独跑。

- [ ] **Step 5: 提交纯 policy**

```powershell
git add mindcraft/src/logic/atoms/dig_policy.js mindcraft/tools/atom_dig_policy_unit.mjs
git commit -m "refactor(w5): extract pure dig policy"
```

---

### Task 3: 将 `act_dig` 切成 adapter

**Files:**
- Modify: `mindcraft/src/agent/library/act_dig.js`
- Test: `mindcraft/tools/atom_dig_policy_unit.mjs`
- Test: `mindcraft/tools/act_p0_unit.mjs`
- Test: `mindcraft/tools/act_p1_unit.mjs`

**Interfaces:**
- `act_dig.isDiggable` remains exported and returns the same boolean.
- `canDigReason(bot, block)` remains exported and returns the same `{can, why}`.
- `digBlock(bot, pos, opts)` does not change its result/error behavior.

- [ ] **Step 1: 先写 adapter parity 断言**

在现有测试文件中增加或保留断言：`canDigReason` 的返回值与 `canDigFromSnapshot` 的 plain snapshot 结果一致；至少覆盖 Task 1 的 8 个 case。不要断言 `digBlock` 的内部实现。

- [ ] **Step 2: 运行确认 parity 失败**

```powershell
node tools/atom_dig_policy_unit.mjs
```

Expected: adapter 尚未接 policy，parity 用例 FAIL。

- [ ] **Step 3: 修改 `act_dig.js` 最小 adapter**

保留 `digBlock` 原样。只把顶部 `UNDIGGABLE`/`isDiggable` 替换为 policy re-export，并把 `canDigReason` 改成：

```js
import { isDiggableSnapshot, canDigFromSnapshot } from '../../logic/atoms/dig_policy.js';

export const isDiggable = isDiggableSnapshot;

export function canDigReason(bot, block) {
    const inv = bot?.inventory;
    let raw = null;
    if (inv && typeof inv.items === 'function') {
        try { raw = inv.items(); } catch { raw = null; }
    }
    const inventoryReadable = Array.isArray(raw);
    const items = inventoryReadable
        ? raw.map((it) => {
            const id = Number.isFinite(it?.type)
                ? it.type
                : (bot?.registry?.itemsByName?.[it?.name]?.id ?? null);
            let harvestable = null;
            if (id != null) {
                if (typeof block?.canHarvest === 'function') {
                    try { harvestable = !!block.canHarvest(id); } catch { harvestable = null; }
                } else if (block?.harvestTools) {
                    try { harvestable = !!block.harvestTools[id]; } catch { harvestable = null; }
                }
            }
            return {
                ...it,
                type: id,
                harvestable,
                maxDurability: it?.maxDurability ?? 0,
                durabilityUsed: it?.durabilityUsed ?? 0,
            };
        })
        : [];
    return canDigFromSnapshot({
        block,
        health: bot?.health,
        inventoryReadable,
        items,
    });
}
```

保留 `block.canHarvest` 的原有兜底逻辑；如果 `block.canHarvest` 不可读，adapter 可用 `block.harvestTools[id]` 计算 `harvestable`，但该兜底也必须在 adapter，不得放进 logic。

- [ ] **Step 4: 运行 focused tests**

```powershell
node tools/atom_dig_policy_unit.mjs
node tools/act_p0_unit.mjs
node tools/act_p1_unit.mjs
```

Expected: 三个脚本全 PASS；`act_p0`/`act_p1` 的既有错误码和异步行为不变。

- [ ] **Step 5: 提交 adapter**

```powershell
git add mindcraft/src/agent/library/act_dig.js mindcraft/tools/atom_dig_policy_unit.mjs
git commit -m "refactor(w5): make dig policy an agent adapter"
```

---

### Task 4: W5.2a 门禁与交接

**Files:**
- Modify: `docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md`
- Verify: `mindcraft/tools/skills_import_graph_unit.mjs`
- Verify: `mindcraft/tools/skills_atom_parity_unit.mjs`
- Verify: `mindcraft/tools/unit_all.mjs`

- [ ] **Step 1: 跑专项门禁**

```powershell
cd E:\我的世界ai\mindcraft
node tools/atom_dig_policy_unit.mjs
node tools/act_p0_unit.mjs
node tools/act_p1_unit.mjs
node tools/skills_atom_parity_unit.mjs
node tools/skills_import_graph_unit.mjs
```

Expected: 全 PASS；logic 文件没有 agent/mineflayer/vec3 import；18 个 manifest、catalog、always-show 集合不变。

- [ ] **Step 2: 跑全量门禁**

```powershell
node tools/unit_all.mjs
npm run gate
npm run lint:tools
```

Expected: unit_all 至少 212/212、5 skipped；gate/lint 通过。

- [ ] **Step 3: 记录 W5.2a 完成证据**

在 W5 计划中写入：

```text
W5.2a dig policy 已完成：
- src/logic/atoms/dig_policy.js
- act_dig.js remains adapter
- atom_dig_policy_unit: snapshot parity PASS
- act_p0/act_p1/skills_atom_parity/skills_import_graph PASS
- unit_all/gate/lint PASS
```

- [ ] **Step 4: 提交文档**

```powershell
git add docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md
git commit -m "docs(w5): record dig policy slice"
```

---

## Self-Review

- 覆盖性：本计划只覆盖 W5.2 的 `dig` 原子组；`attack`、`tunnel`、`wait` 留给各自独立计划，符合 W5.2 的提交边界。
- 边界：`logic/atoms/dig_policy.js` 只接收 plain snapshot；bot、方块方法、registry 和所有副作用都在 `act_dig.js` adapter。
- 回归：保留 `oak_log` 徒手可挖、石头需要正确工具、磨损工具、错误工具、inventory 不可读、health<=0 和既有 `digBlock` 错误码。
- 安全：不新增依赖、不改 `skills.*` API、不新增 terrain/navigation HTTP/socket 事件，不触碰主世界存档。
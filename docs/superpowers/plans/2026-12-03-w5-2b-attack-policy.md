# W5.2b Attack Policy / Adapter Split Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 `act_attack.js` 中的 `isAttackable` 和攻击冷却纯判定迁入 `src/logic/atoms/attack_policy.js`，保留 bot-bound 寻敌、pvp/挥击、等待和 ActionResult wrapper。

**Architecture:** `logic/atoms/attack_policy.js` 只接收 plain entity/cooldown snapshot，返回 boolean 或 plain decision；`act_attack.js` 负责读取实体字段和 `bot.__lastAttackAt`，并继续执行真实攻击。`attackEntity` 的 pvp 循环、`attackOnce` 的朝向/挥击/掉血校验和所有错误码保持不变。

**Tech Stack:** Node.js ESM、现有 fake entity/fixture、现有 `skills_attack_guard_unit`、ESLint、PowerShell；不新增第三方依赖。

**Spec:** `docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md` §W5.2；`docs/arch/00-分层设计.md`；`docs/adr/ADR-0002-后端分层与service双形态.md`

## Global Constraints

- 不改变 `skills.*` 导出名、`getSkillDocs()` 名称集合、18 个 composite manifest 的 `name/params/timeoutMs/codes`。
- `logic/atoms` 不得 import agent、controller、mineflayer、vec3、settings、文件或 SQLite。
- 纯 logic 只接收 plain object/array/Map；bot、entity 方法、pvp 和输入动作留在 agent adapter。
- 不放第二套 `ActionResult` 或错误码；logic 返回 boolean/plain decision，agent wrapper 继续使用 `ok`/`fail`。
- W5.2 按 atom 组独立提交；本计划只做 `attack`，不顺手迁 `tunnel`/`wait`。
- 真机未验证不得把 W5.2 整体标记完成。

---

## File Structure

- Create: `mindcraft/src/logic/atoms/attack_policy.js` — 纯实体资格与冷却判定。
- Modify: `mindcraft/src/agent/library/act_attack.js` — 只改 `isAttackable` 和 `ATTACK_COOLDOWN_MS`/冷却 adapter；保留攻击副作用。
- Create: `mindcraft/tools/atom_attack_policy_unit.mjs` — baseline、snapshot 和 adapter parity。
- Modify: `docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md` — W5.2b 状态。
- Modify: `compat.lock.json` — child 变更后重新 stamp。

---

### Task 1: 冻结现有 attack 判定

**Files:**
- Create: `mindcraft/tools/atom_attack_policy_unit.mjs`
- Test: `mindcraft/tools/atom_attack_policy_unit.mjs`

**Interfaces:**
- Consumes: `isAttackable(entity)`, `ATTACK_COOLDOWN_MS` from `src/agent/library/act_attack.js`.
- Produces: baseline assertions for valid/invalid/null entity types, no-player/no-item guards, living/health fallback, and cooldown constant 625ms.

- [ ] **Step 1: 写 baseline cases**

使用当前 `act_attack.js` 直接调用 `isAttackable`，至少覆盖：

```js
const cases = [
    { name: 'null', entity: null, expected: false },
    { name: 'invalid', entity: { type: 'hostile', isValid: false }, expected: false },
    { name: 'no type', entity: { name: 'zombie' }, expected: false },
    { name: 'player', entity: { name: 'Steve', type: 'player', health: 20 }, expected: false },
    { name: 'armor_stand', entity: { name: 'armor_stand', type: 'armor_stand' }, expected: false },
    { name: 'item', entity: { name: 'item', type: 'item' }, expected: false },
    { name: 'hostile zombie', entity: { name: 'zombie', type: 'hostile', health: 20 }, expected: true },
    { name: 'animal cow', entity: { name: 'cow', type: 'animal', health: 10 }, expected: true },
    { name: 'unknown type with health', entity: { name: 'plugin_mob', type: 'custom', health: 10 }, expected: true },
    { name: 'unknown type no health', entity: { name: 'marker', type: 'custom' }, expected: false },
];
```

同时断言 `ATTACK_COOLDOWN_MS === 625`，并保留「玩家与僵尸同屏时只打僵尸」的 negative control（可复用现有 `skills_attack_guard_unit` 的 fake entity 形状，不在本任务改生产代码）。

- [ ] **Step 2: 运行 baseline**

```powershell
cd E:\我的世界ai\mindcraft
node tools/atom_attack_policy_unit.mjs
```

Expected: baseline 全部通过；若现有行为不一致，记录 baseline finding，不修生产代码。

- [ ] **Step 3: 提交 fixture**

```powershell
git add mindcraft/tools/atom_attack_policy_unit.mjs
git commit -m "test(w5): freeze attack policy baseline"
```

---

### Task 2: 实现纯 attack policy

**Files:**
- Create: `mindcraft/src/logic/atoms/attack_policy.js`
- Test: `mindcraft/tools/atom_attack_policy_unit.mjs`

**Interfaces:**
- `isAttackableSnapshot(entity) -> boolean`
- `ATTACK_COOLDOWN_MS = 625`
- `cooldownRemaining(lastAttackAt, now = Date.now(), cooldownMs = ATTACK_COOLDOWN_MS) -> number`

- [ ] **Step 1: 写纯函数 tests**

在 `atom_attack_policy_unit.mjs` 导入：

```js
import {
    isAttackableSnapshot,
    ATTACK_COOLDOWN_MS as PURE_ATTACK_COOLDOWN_MS,
    cooldownRemaining,
} from '../src/logic/atoms/attack_policy.js';
```

断言：

- pure snapshot 对 Task 1 的每个 entity case 给出相同 boolean；
- `ATTACK_COOLDOWN_MS === 625`；
- `cooldownRemaining(0, 0) === 625`；
- `cooldownRemaining(0, 625) === 0`；
- `cooldownRemaining(0, 900) === 0`（不返回负数）；
- `cooldownRemaining(Number.NaN, 0)` 与现有 `attackOnce` 的 `Number(lastAttackAt ?? 0)` 语义一致（NaN 不应被误改为未冷却判断，记录实际行为并在 adapter parity 中断言）。

- [ ] **Step 2: 运行确认失败**

```powershell
node tools/atom_attack_policy_unit.mjs
```

Expected: FAIL，模块不存在。

- [ ] **Step 3: 写最小实现**

```js
export const ATTACK_COOLDOWN_MS = 625;

const NOT_ATTACKABLE_TYPES = new Set([
    'player', 'armor_stand', 'item', 'experience_orb', 'arrow', 'snowball',
    'boat', 'minecart', 'tnt', 'falling_block', 'end_crystal', 'fireball',
    'area_effect_cloud', 'item_frame', 'painting', 'leash_knot',
]);
const LIVING_TYPES = new Set(['hostile', 'animal', 'passive', 'mob', 'water_creature', 'ambient']);

export function isAttackableSnapshot(entity) {
    if (!entity || entity.isValid === false) return false;
    const type = entity.type;
    if (!type) return false;
    if (NOT_ATTACKABLE_TYPES.has(type)) return false;
    if (LIVING_TYPES.has(type)) return true;
    return entity.health != null;
}

export function cooldownRemaining(lastAttackAt, now = Date.now(), cooldownMs = ATTACK_COOLDOWN_MS) {
    const last = Number(lastAttackAt ?? 0);
    const remaining = cooldownMs - (now - last);
    return remaining > 0 ? remaining : 0;
}
```

不要在 logic 文件 import contract/agent/mineflayer/vec3。

- [ ] **Step 4: 运行 pure tests**

```powershell
node tools/atom_attack_policy_unit.mjs
```

Expected: pure cases PASS。

- [ ] **Step 5: 提交纯 policy**

```powershell
git add mindcraft/src/logic/atoms/attack_policy.js mindcraft/tools/atom_attack_policy_unit.mjs
git commit -m "refactor(w5): extract pure attack policy"
```

---

### Task 3: 将 `act_attack` 切成 adapter

**Files:**
- Modify: `mindcraft/src/agent/library/act_attack.js`
- Test: `mindcraft/tools/atom_attack_policy_unit.mjs`
- Test: `mindcraft/tools/skills_attack_guard_unit.mjs`

**Interfaces:**
- `act_attack.isAttackable` remains exported and returns the same boolean.
- `ATTACK_COOLDOWN_MS` remains exported from `act_attack.js`, re-exported from logic.
- `attackOnce` cooldown calculation uses `cooldownRemaining(bot.__lastAttackAt, Date.now())`; `attackEntity` and real pvp/swing code remain unchanged.

- [ ] **Step 1: 先写 adapter parity 断言**

在 `atom_attack_policy_unit.mjs` 中让 `canAttack`/`attackOnce` 的 preflight 或 `isAttackable`/cooldown wrapper 与 pure policy 对齐；至少覆盖：
- `isAttackable` re-export equality；
- cooldown `last`/`now` 的 625ms 边界；
- player/armor/item negative controls；
- zombie/animal/health-only positive controls。

- [ ] **Step 2: 运行确认 adapter parity 失败**

```powershell
node tools/atom_attack_policy_unit.mjs
```

Expected: FAIL，adapter 尚未接 pure policy。

- [ ] **Step 3: 修改 `act_attack.js` 最小 adapter**

保留 `attackEntity`、`bareAttack`、`nearestAttackable` 和 `attackOnce` 的真实动作/顺序，只把 eligibility 和 cooldown 计算换成 logic：

```js
import {
    isAttackableSnapshot,
    ATTACK_COOLDOWN_MS,
    cooldownRemaining,
} from '../../logic/atoms/attack_policy.js';

export { ATTACK_COOLDOWN_MS };
export const isAttackable = isAttackableSnapshot;
```

在 `attackOnce` 原冷却判断处使用：

```js
const waitMs = cooldownRemaining(bot.__lastAttackAt, Date.now());
if (waitMs > 0) {
    return fail('NOT_READY', `攻击冷却还差 ${Math.round(waitMs)}ms`, { waitMs });
}
```

不要改 `attackEntity` 的 isAttackable 判断、no-player guard、pvp 循环、`attackOnce` 的朝向/挥击/掉血校验或 timeout。

- [ ] **Step 4: 运行 focused tests**

```powershell
node tools/atom_attack_policy_unit.mjs
node tools/skills_attack_guard_unit.mjs
node tools/act_p0_unit.mjs
node tools/act_p1_unit.mjs
```

Expected: 全 PASS；玩家/物品仍不攻击，僵尸/动物仍可攻击，cooldown 仍是 625ms。

- [ ] **Step 5: 提交 adapter**

```powershell
git add mindcraft/src/agent/library/act_attack.js mindcraft/tools/atom_attack_policy_unit.mjs
git commit -m "refactor(w5): make attack policy an agent adapter"
```

---

### Task 4: W5.2b 门禁与交接

**Files:**
- Modify: `docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md`
- Verify: `mindcraft/tools/unit_all.mjs`
- Verify: `mindcraft/tools/skills_import_graph_unit.mjs`
- Update: `compat.lock.json`

- [ ] **Step 1: 跑专项门禁**

```powershell
cd E:\我的世界ai\mindcraft
node tools/atom_attack_policy_unit.mjs
node tools/skills_attack_guard_unit.mjs
node tools/act_p0_unit.mjs
node tools/act_p1_unit.mjs
node tools/skills_atom_parity_unit.mjs
node tools/skills_import_graph_unit.mjs
```

Expected: 全 PASS；logic 无 agent/mineflayer/vec3 import；18 manifests/catalog/always-show 不变。

- [ ] **Step 2: 跑全量门禁**

```powershell
node tools/unit_all.mjs
npm run gate
npm run lint:tools
```

Expected: unit_all 至少 213/213、5 skipped；gate/lint 通过。

- [ ] **Step 3: 记录 W5.2b 完成证据**

在 W5 计划中记录：
- `src/logic/atoms/attack_policy.js`
- `act_attack.js` remains adapter
- attack policy tests and skills_attack_guard pass
- full gate counts
- W5.2 tunnel/wait still pending

- [ ] **Step 4: docs/compat 提交**

```powershell
git add docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md
git commit -m "docs(w5): record attack policy slice"
node scripts/compat-lock.mjs --stamp
git add compat.lock.json
git commit -m "chore(compat): stamp W5.2b attack policy"
node scripts/compat-lock.mjs --verify
```

---

### Post-review security fix（2026-12-03）

最终复核发现 generic `!attack` 的跨层绕过：`flow_fight.findTarget` 只按 name/type 匹配，
可选中 `type:'player'`；`attackOnce` 又缺少 eligibility 闸，最终会 look/swing。

- 修复 `flow_fight.findTarget` 与 `countEnemiesLeft`：两者都先要求 `isAttackable(e)`，玩家/掉落物/盔甲架等永不进入 fight 目标集或敌人计数。
- 修复 `attackOnce`：在 cooldown/distance/look/swing 之前再次调用 `isAttackable(entity)`，非攻击目标统一返回 `NO_TARGET`，零副作用。
- 回归：`skills_attack_guard_unit` 从 7 项扩到 15 项，覆盖 direct/wrapped `attackOnce(player)`、`fight('player')`、玩家+僵尸混合选择与 `enemiesLeft`。
- TDD 证据：修复前 9/15（`fight(player)` 的 look=1/swing=1；混合场景选中玩家），修复后 15/15。
- child commit：`2e83d73`。
- `!attackPlayer` 仍存在 owner-only 的陈旧命令接线；本切片明确保持 no-player policy，未开启该路径，留给单独决策。

---

## Self-Review

- 覆盖性：只覆盖 W5.2b attack；tunnel/wait 留给后续独立切片。
- 边界：logic 只接受 plain entity snapshot；真实 pvp/装备/朝向/挥击/掉血校验留在 agent。
- 回归：玩家、盔甲架、物品不能攻击；hostile/animal/health-only 仍可攻击；625ms cooldown 不变。
- 安全：不新增依赖、不改 skills API/catalog/manifest、不触碰主世界存档；真实 bot action 仍走原 wrapper。generic fight 与 attackOnce 双层拒绝 player/non-attackable 目标。
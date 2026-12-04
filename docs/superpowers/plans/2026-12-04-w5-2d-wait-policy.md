# W5.2d Wait Policy / Adapter Split Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 `atom_wait.js` 的轮询/截止时间/中断判定迁入 `src/logic/atoms/wait_policy.js`，保留 agent wrapper 的 ActionResult 和真实 sleep。

**Architecture:** pure policy 接收注入的 `now`、`sleep`、`isInterrupted` 和绝对 deadline，返回 plain decision；adapter 负责计算 deadline、读取 bot interrupt、调用真实 sleep，并映射为既有 ActionResult。`false`/`0`/`''` 仍是完成值，`undefined`/`null` 才继续等待。

**Tech Stack:** Node.js ESM、现有 `atom_wait.mjs` fake-clock 测试、ESLint、PowerShell；不新增依赖。

**Spec:** `docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md` §W5.2；`docs/arch/00-分层设计.md`；`docs/adr/ADR-0002-后端分层与service双形态.md`

## Global Constraints

- 不改变 `skills.*` 导出名、`getSkillDocs()` 名称集合、18 个 composite manifest 的 `name/params/timeoutMs/codes`。
- `logic/atoms` 不得 import agent/controller/mineflayer/vec3/settings/文件/SQLite。
- logic 只接收 plain predicate/clock/sleep/isInterrupted；agent 保留 ActionResult 和真实等待。
- `waitUntil`/`waitBool` 的公开签名和所有错误码不变。
- W5.2d 完成后，W5.2 才能标记 complete；W5.3 仍未完成。

---

## File Structure

- Create: `mindcraft/src/logic/atoms/wait_policy.js` — 纯轮询决策。
- Modify: `mindcraft/src/agent/library/atom_wait.js` — thin adapter；`waitUntil`/`waitBool` API 保留。
- Create: `mindcraft/tools/wait_policy_unit.mjs` — deterministic baseline/pure tests.
- Modify: `docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md` — W5.2d/W5.2 status.
- Modify: `compat.lock.json` — child 变更后重新 stamp。

---

### Task 1: 冻结现有 wait 行为

**Files:**
- Create: `mindcraft/tools/wait_policy_unit.mjs`
- Test: `mindcraft/tools/wait_policy_unit.mjs`

**Interfaces:**
- Consumes: `waitUntil(predicate,opts)`, `waitBool(predicate,opts)`, `DEFAULT_INTERVAL_MS` from `src/agent/library/atom_wait.js`.
- Produces: baseline cases for completion values, undefined/null, timeout, predicate throw, interrupt, invalid args, zero timeout, waitBool.

- [ ] **Step 1: 写 deterministic baseline**

使用注入的 `now`/`sleep` 或短真实 timer，覆盖：

```js
const r1 = await waitUntil(() => 42);
const r2 = await waitUntil(() => false);
const r3 = await waitUntil(() => 0);
const r4 = await waitUntil(() => '');
const r5 = await waitUntil(() => undefined, { timeoutMs: 20 });
const r6 = await waitUntil(() => null, { timeoutMs: 20 });
const r7 = await waitUntil(() => { throw new Error('boom'); });
const r8 = await waitUntil('not a function');
const r9 = await waitUntil(() => undefined, { timeoutMs: 0 });
const r10 = await waitBool(() => false);
const r11 = await waitBool(() => undefined, { timeoutMs: 20 });
```

断言 `DEFAULT_INTERVAL_MS === 80`，并验证中断在谓词执行前发生、错误 message 和 `waitedMs` 形状保持不变。

- [ ] **Step 2: 运行 baseline**

```powershell
cd E:\我的世界ai\mindcraft
node tools/wait_policy_unit.mjs
node tools/atom_wait.mjs
```

Expected: baseline 和现有 `atom_wait` 都 PASS；不修生产代码。

- [ ] **Step 3: 提交 fixture**

```powershell
git add mindcraft/tools/wait_policy_unit.mjs
git commit -m "test(w5): freeze wait policy baseline"
```

---

### Task 2: 实现纯 wait policy

**Files:**
- Create: `mindcraft/src/logic/atoms/wait_policy.js`
- Test: `mindcraft/tools/wait_policy_unit.mjs`

**Interfaces:**
- `DEFAULT_INTERVAL_MS = 80`
- `waitUntilPolicy({ predicate, deadline, intervalMs = 80, now = Date.now, sleep, isInterrupted = () => false })`
- Returns plain `{ok:boolean, code?:string, message?:string, value?:any, waitedMs:number}`.
- `waitBoolPolicy(...)` returns boolean (timeout false).

- [ ] **Step 1: 写 pure tests**

用可控 clock/sleep 测：
- `false`/`0`/`''` 立即完成；
- `undefined`/`null` 到 deadline 超时；
- 延迟值在第 N 次谓词后返回；
- 谓词抛错 -> `INTERNAL`；
- `isInterrupted` 在每次谓词前检查；
- `deadline<=now` 立即 TIMEOUT；
- `waitBoolPolicy` 的超时/完成语义。

- [ ] **Step 2: 运行确认失败**

```powershell
node tools/wait_policy_unit.mjs
```

Expected: FAIL because `wait_policy.js` does not exist.

- [ ] **Step 3: 写最小纯实现**

```js
export const DEFAULT_INTERVAL_MS = 80;

export async function waitUntilPolicy({
    predicate, deadline, intervalMs = DEFAULT_INTERVAL_MS,
    now = Date.now, sleep, isInterrupted = () => false,
} = {}) {
    if (typeof predicate !== 'function') {
        return { ok: false, code: 'INTERNAL', message: 'waitUntil 需要一个谓词函数', waitedMs: 0 };
    }
    if (!Number.isFinite(deadline)) {
        return { ok: false, code: 'INTERNAL', message: 'waitUntil 的 deadline 非法', waitedMs: 0 };
    }
    const t0 = now();
    while (now() < deadline) {
        if (isInterrupted()) {
            return { ok: false, code: 'INTERRUPTED', message: '被取消了', waitedMs: now() - t0 };
        }
        let value;
        try { value = predicate(); }
        catch (e) {
            return { ok: false, code: 'INTERNAL', message: `谓词抛错：${String(e?.message ?? e)}`, waitedMs: now() - t0 };
        }
        if (value !== undefined && value !== null) {
            return { ok: true, value, waitedMs: now() - t0 };
        }
        await sleep(intervalMs);
    }
    return { ok: false, code: 'TIMEOUT', message: `等了 ${now() - t0}ms 条件没成立`, waitedMs: now() - t0 };
}
```

不要在 logic import contract/agent/mineflayer/vec3/settings。

- [ ] **Step 4: 运行 pure tests**

```powershell
node tools/wait_policy_unit.mjs
```

Expected: pure cases PASS。

- [ ] **Step 5: 提交纯 policy**

```powershell
git add mindcraft/src/logic/atoms/wait_policy.js mindcraft/tools/wait_policy_unit.mjs
git commit -m "refactor(w5): extract pure wait policy"
```

---

### Task 3: 将 `atom_wait` 切成 adapter

**Files:**
- Modify: `mindcraft/src/agent/library/atom_wait.js`
- Test: `mindcraft/tools/wait_policy_unit.mjs`
- Test: `mindcraft/tools/atom_wait.mjs`

**Interfaces:**
- `waitUntil`/`waitBool` signatures unchanged.
- `DEFAULT_INTERVAL_MS` re-exported from logic.
- Adapter computes `deadline = Date.now() + timeoutMs`, passes `now: Date.now`, real sleep, `isInterrupted: () => interruptible && !!bot?.interrupt_code`.
- Maps policy decision to existing `ok`/`fail` ActionResult and preserves messages/data.

- [ ] **Step 1: 加 adapter parity**

对同一 fake clock/predicate 比较 `waitUntil` 与 `waitUntilPolicy` 的 `ok/code/value/waitedMs`；至少覆盖 false completion、timeout、throw、interrupt、zero timeout。

- [ ] **Step 2: 运行确认 adapter parity 失败**

```powershell
node tools/wait_policy_unit.mjs
```

- [ ] **Step 3: 修改 `atom_wait.js` 最小 adapter**

保留 `waitBool` 语义；不要改公开参数名、timeoutMs 默认 1500、interval 默认 80、错误码或消息。

- [ ] **Step 4: 跑 focused tests**

```powershell
node tools/wait_policy_unit.mjs
node tools/atom_wait.mjs
node tools/act_p0_unit.mjs
node tools/act_p1_unit.mjs
```

Expected: all PASS；旧 `atom_wait` 13/13（或更高）仍绿。

- [ ] **Step 5: 提交 adapter**

```powershell
git add mindcraft/src/agent/library/atom_wait.js mindcraft/tools/wait_policy_unit.mjs
git commit -m "refactor(w5): make wait policy an agent adapter"
```

---

### Task 4: W5.2d/W5.2 门禁与交接

**Files:**
- Modify: `docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md`
- Verify: `mindcraft/tools/unit_all.mjs`
- Verify: `mindcraft/tools/skills_import_graph_unit.mjs`
- Update: `compat.lock.json`

- [ ] **Step 1: focused/full gates**

```powershell
cd E:\我的世界ai\mindcraft
node tools/wait_policy_unit.mjs
node tools/atom_wait.mjs
node tools/act_p0_unit.mjs
node tools/act_p1_unit.mjs
node tools/skills_atom_parity_unit.mjs
node tools/skills_import_graph_unit.mjs
node tools/unit_all.mjs
npm run gate
npm run lint:tools
```

Expected: W5.2d focused all green；unit_all >=215/215 + 5 skipped；gate/lint pass。

- [ ] **Step 2: 更新 W5 状态**

在 master plan 标记 W5.2d complete，并标记 **W5.2 overall complete**；W5.3 manifest/registry catalog 为下一阶段。写明 wait policy pure/adapter 和 `waitUntil`/`waitBool` 兼容。

- [ ] **Step 3: docs/compat 提交**

```powershell
git add docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md docs/superpowers/plans/2026-12-04-w5-2d-wait-policy.md
git commit -m "docs(w5): complete atom policy slices"
node scripts/compat-lock.mjs --stamp
git add compat.lock.json
git commit -m "chore(compat): stamp W5.2 atom policies"
node scripts/compat-lock.mjs --verify
```

---

## Self-Review

- 覆盖性：本计划完成最后一个 W5.2 atom 组，完成后 W5.2 overall 可标记完成。
- 边界：logic 无 bot/agent import；真实 sleep、bot interrupt 和 ActionResult 留在 adapter。
- 回归：false/0/'' completion、undefined/null timeout、throw、interrupt、zero timeout、waitBool 全部覆盖。
- 安全：不新增依赖、不改 skills API/catalog/manifest、不触碰主世界存档。
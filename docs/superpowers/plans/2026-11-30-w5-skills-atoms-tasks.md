# W5 Skills / Atoms / Tasks 迁移 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不改变现有 `skills.*` API、skill catalog 和 bot 运行行为的前提下，以可回滚切片把 `skills.js` 的纯逻辑迁入 `logic/skills/**`、`logic/atoms/**`、`logic/tasks/**`，最终让 `skills.js` 只保留兼容 facade 与 agent adapter。

**Architecture:** 绞杀者式迁移：先冻结 API/catalog/action result 指纹，再迁零依赖 task/atom policy，随后迁 skills 的纯 planning/policy，最后切换 facade；bot 动作、flow 执行、真实世界读写和任务协调器留在 agent。

**Tech Stack:** Node.js ESM、JavaScript、现有 `node tools/*_unit.mjs`、ESLint、PowerShell；不新增第三方依赖。

**Spec:** `docs/adr/ADR-0002-后端分层与service双形态.md`、`docs/arch/00-分层设计.md`；本文件 §0-2 是当前 mindcraft 代码盘点基线。

> 状态：**W5.0 基线冻结、W5.1 task policy、W5.2a dig policy、W5.2b attack policy（含 no-player security fix）、W5.2c tunnel policy、W5.2d wait policy 已完成（W5.2d：2026-12-04）；W5.2 整体完成（W5.2 overall complete）；下一阶段为 W5.3 manifest/registry/catalog；W5 整体仍未完成（W5 overall incomplete）**
> 基于：`E:\我的世界ai\mindcraft` 当前真实代码，而不是早期架构草图  
> 约束：遵循 `docs/adr/ADR-0002-后端分层与service双形态.md`；本文件只定义迁移顺序，不修改业务代码  
> 目标：把 `agent/library/skills.js` 的巨型实现按可回滚切片迁入 `logic/skills/**`、`logic/atoms/**`、`logic/tasks/**`，同时保留模型可调用的 skill catalog 和现有 `skills.*` API。


## Global Constraints

- 不改变 `skills.*` 导出名、`getSkillDocs()` 名称集合、`SkillLibrary.always_show_skills` 精确查找，以及 18 个 composite manifest 的 `name/params/timeoutMs/codes`。
- 不在一个提交里混迁纯逻辑与真实 bot action；每个阶段必须可单独 revert。
- `logic/skills`、`logic/atoms`、`logic/tasks` 不得 import `agent/**`、`mindcraft/**`、`controller/**`；不得直接读取 `settings.js`、文件或 SQLite。
- 纯逻辑不持有 bot/mineflayer 对象；真实动作、flow 执行和 task 协调器留在 agent。
- 完成前必须有 W5.0 fixture、定向单测、`npm run lint`、`npm run gate`，以及真实单 bot/多 bot smoke；真机未验证不得标记完成。

---

## 0. 结论先行

W5 **不能一次性把 `skills.js` 搬空**。

当前事实：

- `skills.js` 约 **6255 行**、**99 个导出**；
- 顶层导入约 **35 个**，并混有 bot、world、memory、pathfinder、settings、terrain、storage 等运行时依赖；
- `skills.js` 仍包含多条 `flow_follow`、导航、建筑、仓库、地形和任务代码；
- `atom_*` / `act_*` 大多不是纯函数，直接持有 bot、方块读写、控制键或 mineflayer 行为；
- `flow_*` / `strat_*` 执行真实的挖掘、合成、移动、搭建和多 bot 协调；
- `tasks.js` 还有文件进度、命令执行、进程收尾和多 bot 等待；
- `library/index.js` 依赖 `skills` 的**函数源码 JSDoc** 生成模型可见文档；
- `composite_registry.js` 启动时校验 manifest，`skill_library.js` 负责渐进披露和 always-show 文档。

因此 W5 的正确策略是：

```text
先冻结 skills API + catalog + action result 指纹
-> 先迁零依赖 task/atom 策略
-> 再迁 skills 的纯 planning / policy / view helper
-> 保留 bot adapter、flow 执行、真实动作
-> composite registry / docs adapter 最后收口
-> skills.js 最后变成 facade
```

**高风险部分必须留在 agent 层或按真机验证分阶段迁移**：

- `act_climb` / `act_swim` / `act_pillar` / `act_dig` 的真实动作；
- `atom_input_move` / `atom_input_mouse` / `atom_input_inventory`；
- `flow_mine` / `flow_build` / `flow_store` / `flow_collect` 的执行循环；
- `flow_follow` 的 player tracking、pathfinder、重规划；
- `tasks.js` 的 `Task` 协调器；
- `cooking_tasks.js` 的 27 处世界命令；
- `construction_tasks.js` 中依赖真实世界的 blueprint/world 交互；
- 多 bot `killAll` / `cleanKill` / `waitForAgents` 的真实进程边界。

---

## 1. 当前真实依赖盘点

### 1.1 `skills.js`

文件：

`E:\我的世界ai\mindcraft\src\agent\library\skills.js`

规模：

```text
6255 lines
99 exports
35 top-level imports
```

当前导入类别：

| 类别 | 当前依赖 |
|---|---|
| 世界/记忆 | `world.js`、`landmarks.js`、`memory_store.js`、`world_model.js` |
| 路径 | `bot_paths.js`、`mindcraft/src/agent/library/path_3d.js`、`nav_core.js`、`nav_pathfinder.js` |
| 原子动作 | `act_climb.js`、`act_craft.js`、`act_items.js`、`act_attack.js`、`atom_tunnel.js`、`atom_input_*.js`、`atom_wait.js`、`atom_read.js` |
| 查询/安全 | `query_tree.js`、`query_perceive.js`、`query_safe.js` |
| 流程/策略 | `flow_follow.js` |
| 地形 | `terrain3d.js`、`terrain_view.js` |
| 存储 | `storage.js` |
| 合约/规则 | `contract.js`、`rules.runtime.js` |
| 第三方 | `mineflayer-pathfinder`、`vec3` |
| 配置 | `settings.js` |

关键风险：

1. `skills.js` **不是单一域文件**，而是 inventory、crafting、combat、building、storage、terrain、route、tree、task 的集合。
2. `skills.js` 还包含中段 import（如 `storage.js`、`terrain3d.js`、`path_3d.js`），说明历史拆分的 import 边界已经不稳定。
3. 多处函数直接把 bot 作为唯一输入；不能因为名字叫 skill 就搬进纯 logic。
4. `skills.js` 顶层 import `settings.js` 并计算 `blockPlaceDelay/useDelay`；纯 logic 不能复制这段配置读取，必须注入配置。

### 1.2 atoms / acts

实际文件（部分）：

```text
act_attack.js        act_blockuse.js      act_climb.js
act_container.js     act_craft.js         act_dig.js
act_entity.js        act_farm.js          act_fish.js
act_items.js         act_pillar.js        act_place.js
act_rest.js          act_step.js          act_swim.js
atom_input_inventory.js
atom_input_misc.js   atom_input_mouse.js  atom_input_move.js
atom_look.js         atom_read.js         atom_tunnel.js
atom_wait_item.js    atom_wait.js
```

判断：

- `atom_input_*`、`atom_read` 直接读写 bot / block / entity / control state；
- `act_*` 多数是 bot-bound action implementation；
- 真正适合迁 `logic/atoms` 的是**纯判定、纯规划、纯结果策略**，例如：
  - 可挖/可打/可放置判定；
  - tunnel safe-zone 几何判断；
  - wait 轮询策略；
  - action result 与错误码归一化；
  - recipe/需求计算中不读 bot 的部分。

**不适合本轮迁的**：

- `act_swim` / `act_climb` / `act_pillar` / `act_step` 的实际控制；
- `atom_input_*` 的按键、鼠标、窗口操作；
- 任何依赖 `bot.blockAt`、`bot.pathfinder`、`bot.controlState` 的函数，除非先拆成 snapshot + policy 两部分。

### 1.3 flows / strategies / registry

`composite_registry.js` 约 **735 行**，显式注册 18 个 flow/strategy 条目：

- collect
- follow
- pickup
- platform
- escape
- craft
- smelt
- store
- fetch
- eat
- mine
- farm
- fight
- build
- shelter
- obtain
- tool_tier
- first_night

当前职责：

- 显式 import，不扫描目录；
- 启动时 `validateManifest()` / `validateRegistry()`；
- `parseSkillArgs()`；
- `makeCtx()` 注入 `agent`、`board`、`deadline`、`jobBudget`、`onEvent`；
- `listSkills()` / `runSkill()`；
- `runSkill()` 接收字符串参数，校验后调用对应 `run(bot,args,ctx)`。

关键约束：

- **manifest 名称、顺序、参数格式、timeoutMs、codes 不能改变**；
- `makeCtx().onEvent` 是 trace 的唯一写入口；
- `runSkill` 的 `board`/`ctx` 注入必须保留；
- `flow_*` / `strat_*` 的执行代码不能在迁移中被等同于纯 planning 代码。

### 1.4 skill catalog

`skill_library.js` 约 **211 行**：

- `getSkillDocs()` 来自 `library/index.js`；
- `docHelper()` 通过 `function.toString()` 截取 JSDoc；
- `always_show_skills` 有 11 个固定名字；
- `getSkillCatalog()`、`getSkillDoc()`、`getRelevantSkillDocs()` 依赖完整的 doc index；
- 如果没有 JSDoc，函数会被跳过；如果 re-export 破坏了函数源码/文档，模型会失去技能。

**因此 `skills.js` 不能直接变成只做 `export * from ...` 的空壳，除非同时迁移并冻结 JSDoc。**

### 1.5 task layer

`src/agent/tasks` 当前规模：

| 文件 | 行数 | 当前职责 |
|---|---:|---|
| `tasks.js` | 845 | `Task` 协调器、world setup、命令、等待、进度文件 |
| `construction_tasks.js` | 1114 | Blueprint、校验、procedural generation、world 读取 |
| `cooking_tasks.js` | 364 | 厨房世界搭建、命令、任务启动 |
| `task_end_policy.js` | 148 | 纯任务收场判定，已是零依赖 |
| `wait_for_teammates.js` | 150 | 可注入 clock/sleep 的 teammate 等待 |
| `task_chat.js` | 101 | slash 命令分类 + bot.chat sink 闸 |

任务层应拆成：

```text
logic/tasks/end_policy.js      纯任务结束策略
logic/tasks/wait_policy.js     纯 teammate 等待策略
logic/tasks/chat_policy.js     纯命令分类策略
agent/tasks/task_chat.js       保留 bot.chat sink guard
agent/tasks/tasks.js           保留 Task 协调器
agent/tasks/cooking_tasks.js   保留世界命令 adapter
agent/tasks/construction_tasks.js
  - Blueprint/procedural 纯数据部分可后迁
  - world 读取/设置保留 adapter
```

`wait_for_teammates.js` 已经是可注入实现，是 W5 的**第一批低风险迁移对象**。  
`task_end_policy.js` 也是零依赖纯策略，可先迁并保留旧路径 re-export。

### 1.6 实际调用方

必须保持兼容的调用方：

- `E:\我的世界ai\mindcraft\src\agent\agent.js`
  - `import * as skills from './library/skills.js'`
- `E:\我的世界ai\mindcraft\src\agent\commands\actions.js`
  - `import * as skills`
- `E:\我的世界ai\mindcraft\src\agent\commands\queries.js`
  - `import * as skills`
- `E:\我的世界ai\mindcraft\src\agent\library\index.js`
  - `Object.values(skills)`
- `E:\我的世界ai\mindcraft\src\agent\library\composite_registry.js`
  - flow/strategy manifest 和执行入口
- 各类 `tools/skill_*`、`tools/flow_*`、`tools/strat_*`、`tools/atom_*`、`tools/task_*` 测试

因此第一阶段不能改变：

- `skills.*` 导出的函数名；
- manifest 名、顺序、参数格式；
- `ActionResult` 的 `{ok, code, message, data}` 语义；
- `getSkillDocs()` 的可见技能集合；
- `runSkill()` / `listSkills()` 的外部行为。

---

## 2. 分层边界与最小接口

### 2.1 ADR-0002 依赖规则

W5 迁移后的依赖方向必须保持：

```text
logic/skills  ──-> model / api / dao / service
logic/atoms   ──-> model / api / dao / service
logic/tasks   ──-> model / api / dao / service

agent/library/skills.js
agent/library/act_*.js
agent/library/atom_*.js
agent/library/flow_*.js
agent/tasks/*.js
  ──-> logic/**
  ──-> bot/world/pathfinder/control adapters
```

禁止：

- `logic/skills` / `logic/atoms` / `logic/tasks` import `agent/**`；
- `logic` import `mindcraft/**` 历史目录；
- 纯 logic import `mineflayer`、`vec3` bot instance、`bot.blockAt`、`bot.pathfinder`；
- controller 直接 import skills；
- 为了拆文件而在 `logic` 里放第二套 `ActionResult` 或错误码。

### 2.2 纯逻辑与 adapter 的分界

| 内容 | 目标 |
|---|---|
| inventory/material/需求计算 | `logic/skills/**`，输入 snapshot |
| task end/wait/chat 判定 | `logic/tasks/**`，输入 plain state + injected clock/permission |
| action predicate、safe-zone、wait policy | `logic/atoms/**`，输入 plain snapshot |
| 实际 bot 输入、方块读写、pathfinder、窗口 | 保留 agent `act_*` / `atom_*` |
| flow/strategy 真实执行 | 保留 agent `flow_*` / `strat_*`，只迁纯 planner |
| `Task` 进程协调、文件进度、killAll | 保留 `agent/tasks/tasks.js` |
| JSDoc 提取、模型技能目录 | 保留 adapter，读 frozen catalog |

### 2.3 最小接口

#### Skill planning port

```js
// logic/skills/materials.js
planMaterials(required, inventorySnapshot, options)
  -> { ok, steps, missing, rejected }

// logic/skills/inventory.js
summarizeInventory(snapshot)
  -> { items, freeSlots, tools, warnings }
```

#### Atom policy port

```js
// logic/atoms/predicates.js
canDig({ block, heldItem, inventory, rules })
  -> { ok, code, reason }

// logic/atoms/tunnel.js
computeSafeZone(input)
checkTunnelStep(zone, step, worldSnapshot)
  -> { ok, code, reason }

// logic/atoms/wait.js
waitPolicy({ deadlineMs, intervalMs, now, predicate })
  -> decision / event descriptors
```

#### Task policy port

```js
// logic/tasks/end_policy.js
decideTaskEnd(result) -> { action, reason, message }
applyTaskEnd(agentPort, result, opts) // 纯判定 + adapter 调用

// logic/tasks/wait_policy.js
waitForAgents({ required, present, timeoutMs, intervalMs, now, sleep })

// logic/tasks/chat_policy.js
classifyTaskChat(text, { allowCheats, slashVerdict })
  -> { ok, command, cheat, reason }
```

#### Skill facade contract

```js
// agent/library/skills.js
export async function skillName(bot, ...args) {
    const snapshot = adapter.readSnapshot(bot);
    return logicSkill.logicName(snapshot, ...args);
}
```

约束：

- facade 保留原函数名和 JSDoc；
- adapter 负责读取 bot/world/control；
- logic 只接收 plain object/array/Map；
- 真实副作用的 `ok/error/event` 由 adapter 执行；
- `onEvent` 不在 logic 里直接写 `trace_bus`。

---

## 3. W5 分级迁移阶段

每个阶段都必须独立可回滚。  
**一个阶段只允许一个目的**：纯函数搬迁、adapter 搬迁、registry 搬迁、catalog 搬迁、真实动作迁移不能混在同一提交。

### W5.0 冻结基线（已完成）

**完成证据（2026-11-30）**

- `tools/skills_facade_fingerprint_unit.mjs`：100 个导出 / 99 函数 / 103 条文档，6/6
- `tools/skills_import_graph_unit.mjs`：18 个 manifest、11 个 always-show、catalog hash，25/25
- `tools/task_policy_unit.mjs`：37/37
- 提交：`b9dde97`

**目标**

- 冻结 `skills` 导出名、manifest catalog、ActionResult、JSDoc/catalog 指纹；
- 建立迁移前测试和对比样本。

**文件**

- 本计划文件；
- 新增测试（建议名称）：
  - `tools/skills_facade_fingerprint_unit.mjs`
  - `tools/skills_import_graph_unit.mjs`
  - `tools/task_policy_unit.mjs`
- 不改任何业务文件。

**接口**

- `SkillApiSnapshot`：`Object.keys(skills)`、函数名、`getSkillDocs()` 名称集合；
- `ManifestSnapshot`：18 个 manifest 的 `name/level/params/timeoutMs/codes`；
- `ActionResultFingerprint`：典型 atom/flow 的 `{ok, code, data}`。

**测试**

```powershell
cd E:\我的世界ai\mindcraft
node tools/skills_property_guard_unit.mjs
node tools/skills_fakesuccess_unit.mjs
node tools/skills_attack_guard_unit.mjs
node tools/skills_atom_parity_unit.mjs
node tools/step_runner_unit.mjs
node tools/atom_all.mjs
node tools/act_p0_unit.mjs
node tools/act_p1_unit.mjs
node tools/strat_obtain_unit.mjs
node tools/strat_tool_tier_unit.mjs
node tools/strat_first_night_unit.mjs
node tools/r6_task_end_unit.mjs
node tools/warehouse_build_unit.mjs
```

**提交边界**

- 一个测试/基线提交，不进入运行路径；
- 不修测试中发现的业务行为，只记录基线或单独开缺陷单。

**验收门**

- 所有基线退出码为 0；
- catalog 名单、manifest 名单、`always_show_skills` 完全一致；
- 生成指纹保存为 fixture，不依赖真实时间或随机 map。

**回滚**

- 删除新增测试即可；业务代码不受影响。

---

### W5.1 零依赖 task policy 先行（已完成）

**完成证据（2026-11-30）**

- `logic/tasks/end_policy.js`：`decideTaskEnd` / `applyTaskEnd` / `teammateState`
- `logic/tasks/wait_policy.js`：`waitForAgents` / `readEnvMs` / `describeWaitResult`
- `logic/tasks/chat_policy.js`：注入 `slashVerdict` 的纯分类；bot.chat sink guard 仍在 agent adapter
- 旧 `src/agent/tasks/{task_end_policy,wait_for_teammates,task_chat}.js` 保留兼容 re-export/adapter
- `r6_task_end_unit` 25/25、`runtime_survival_unit` 64/64、`atom_input_unit` 23/23
- 提交：`7384e39`、`09a816a`、`a71dcdb`

**目标**

先把已经接近纯函数的 task policy 收口，验证 `logic/tasks` 的目录、兼容 re-export 和测试方式。

**文件**

新增：

- `src/logic/tasks/end_policy.js`
- `src/logic/tasks/wait_policy.js`
- `src/logic/tasks/chat_policy.js`

修改兼容入口：

- `src/agent/tasks/task_end_policy.js`
- `src/agent/tasks/wait_for_teammates.js`
- `src/agent/tasks/task_chat.js`

保留：

- `src/agent/tasks/tasks.js`
- `src/agent/tasks/cooking_tasks.js`
- `src/agent/tasks/construction_tasks.js`

**接口**

- `decideTaskEnd(result)` / `applyTaskEnd(agent, result, opts?)`
- `teammateState({ now, elapsedSec, present, required, missingSince, graceMs, minElapsedSec })`
- `waitForAgents({ required, present, timeoutMs, intervalMs, now, sleep })`
- `classifyTaskChat(text, { allowCheats, slashVerdict })`
- `slashVerdict` 与 `installTaskChatGuard` / `uninstallTaskChatGuard` 由 `src/agent/tasks/task_chat.js` adapter 注入或保留；`logic/tasks` 不 import `agent/**`。
- 旧路径 re-export 同名符号，不改变调用点。

**测试**

```powershell
node tools/r6_task_end_unit.mjs
node tools/runtime_survival_unit.mjs
node tools/task_pickup_unit.mjs
node tools/atom_input_unit.mjs
```

新增：

- `tools/task_end_policy_fingerprint_unit.mjs`
- `tools/wait_policy_unit.mjs`
- `tools/task_chat_policy_unit.mjs`

必须断言：

- `success` 才允许 `shutdown_all`；
- 缺同伙/超时/未知真值只 `detach_self`，绝不 `killAll`；
- wait 的 timeout/interval 夹紧和 `present()` 重读不变；
- slash 白名单和 `ALLOW_TASK_CHEATS=1` 语义不变；
- bot.chat sink guard 仍在 agent adapter。

**提交边界**

- C1：只迁 `task_end_policy` + re-export；
- C2：只迁 `wait_for_teammates`；
- C3：只迁 `task_chat` 纯分类；
- `Task`/`CookingTaskInitiator` 不动。

**验收门**

- 旧 import 路径仍可 import；
- `killAll`/`cleanKill` 调用次数和退出码与基线一致；
- `npm run lint` 通过，logic 不出现 `agent/**` import。

**回滚**

- 旧文件恢复原实现或 re-export 回旧路径；只影响三个纯 task policy。

---

### W5.2 Atom policy / adapter 拆分

**状态（2026-12-04）：W5.2a dig policy、W5.2b attack policy（含 no-player security fix）、W5.2c tunnel policy、W5.2d wait policy 完成；W5.2 整体完成（W5.2 overall complete）。下一阶段为 W5.3 manifest/registry/catalog；W5 整体仍未完成（W5 overall incomplete）。**

W5.2a dig policy 已完成：
- `src/logic/atoms/dig_policy.js` 纯逻辑已落地，无 agent/controller/mineflayer/vec3/settings import。
- `act_dig.js` remains adapter；真实挖掘动作仍留在 agent。
- `atom_dig_policy_unit`: snapshot parity `108/108` PASS（child `034f797`）。
- focused: `act_p0_unit 32/32`、`act_p1_unit 45/45`、`skills_atom_parity_unit 14/14`、`skills_import_graph_unit 27/27` PASS。
- full: `unit_all 213/213，5 skipped`；`npm run gate` PASS；`npm run lint:tools` PASS。
- `skills_import_graph_unit` 复核 18 个 manifest、catalog、always-show 集合不变。

W5.2b attack policy 已完成（2026-12-03，child `2e83d73`；pure policy/adapter 落于 `070aaca`）：
- `src/logic/atoms/attack_policy.js` 纯逻辑已落地，无 agent/controller/mineflayer/vec3/settings import。
- `act_attack.js` remains adapter；真实寻敌、pvp/挥击、等待和 ActionResult wrapper 仍留在 agent。`attackOnce` 在 cooldown/distance/look/swing 之前再做一次 `isAttackable` 防御闸。
- `atom_attack_policy_unit 46/46`、`skills_attack_guard_unit 15/15`；focused：`act_p0_unit 32/32`、`act_p1_unit 45/45`、`skills_atom_parity_unit 14/14`、`skills_import_graph_unit 27/27` PASS。
- full: `unit_all 214/214，5 skipped`；`npm run gate` PASS；`npm run lint:tools` PASS。
- `skills_import_graph_unit` 复核 18 个 manifest、catalog、always-show 集合不变。
- security review：`flow_fight.findTarget` / `countEnemiesLeft` 均按 `isAttackable` 过滤；`fight(player)` 返回 `NO_TARGET` 且零副作用，混合玩家+僵尸只选僵尸。
- `!attackPlayer` 仍是 owner-only 的陈旧路径；本切片坚持 no-player policy，未启用任何玩家攻击。

W5.2c tunnel policy 已完成（2026-12-03，child `5ff140d`；pure policy/adapter 落于 `64f24ac` / `5ff140d`）：
- `src/logic/atoms/tunnel_policy.js` 纯逻辑已落地，无 agent/controller/mineflayer/vec3/settings import；只接收 plain `from/dir/zone/readBlock` snapshot。
- `atom_tunnel.js` remains adapter；`tunnelStep` 的 dig/move/jump/sleep/event/error 顺序和副作用保持不变（adapter 前后函数体 byte-identical）。
- focused: `tunnel_policy_unit 25/25`、`test_tunnel 41/41`、`test_climb 21/21`、`step_runner_unit 5/5`、`skills_atom_parity_unit 14/14`、`skills_import_graph_unit 27 passed` PASS。
- full: `unit_all 215/215，5 skipped`；`npm run gate` PASS；`npm run lint:tools` PASS。
- `skills_import_graph_unit` 复核 18 个 manifest、catalog、always-show 集合不变。
- W5.2d wait policy 随后完成（见下）；W5.2 整体完成。

W5.2d wait policy 已完成（2026-12-04，child `35c1ec8`；pure policy/adapter 落于 `e33a298` / `35c1ec8`）：
- `src/logic/atoms/wait_policy.js` 纯逻辑已落地，无 agent/controller/mineflayer/vec3/settings import；只接收注入的 `predicate`、`deadline`、`now`、`sleep`、`isInterrupted`。
- `atom_wait.js` remains adapter；负责计算绝对 deadline、读取 bot interrupt、执行真实 sleep，并映射既有 `ActionResult`；`waitUntil` / `waitBool` 的公开签名、完成值语义（`false`/`0`/`''` 算完成）、错误码和消息保持不变。
- focused: `wait_policy_unit 39/39`、`atom_wait 14/14`、`act_p0_unit 32/32`、`act_p1_unit 45/45`、`skills_atom_parity_unit 14/14`、`skills_import_graph_unit 27 passed` PASS。
- full: `unit_all 216/216，5 skipped`；`npm run gate` PASS；`npm run lint:tools` PASS。
- `skills_import_graph_unit` 复核 18 个 manifest、catalog、always-show 集合不变；无 production 层 API/catalog/manifest 变化。
- 下一阶段为 W5.3 manifest/registry/catalog；W5 整体仍未完成。

**目标**

先把 atoms 的纯判定下沉，保留 bot 输入动作。

**文件**

新增：

- `src/logic/atoms/dig_policy.js`
- `src/logic/atoms/attack_policy.js`
- `src/logic/atoms/tunnel_policy.js`
- `src/logic/atoms/wait_policy.js`
- `src/logic/atoms/result_policy.js`

修改：

- `src/agent/library/act_dig.js`（仅 wrapper）
- `src/agent/library/act_attack.js`（仅 wrapper）
- `src/agent/library/atom_tunnel.js`（纯几何/策略部分 wrapper）
- `src/agent/library/atom_wait.js`（轮询 policy wrapper）

**接口**

```js
canDig({ blockName, blockHardness, heldItem, inventory, rules })
  -> { ok, code, reason }

isAttackable({ entityName, entityType, isPlayer, ctx })
  -> { ok, code, reason }

computeSafeZone({ center, radius, bounds })
checkStep({ zone, from, to, blockAt })
  -> { ok, code, reason }

waitUntilPolicy({ predicate, deadline, intervalMs, now, sleep, isInterrupted })
  -> { ok, code, value, message, waitedMs }
waitBoolPolicy(...) -> boolean
```

**测试**

```powershell
node tools/atom_all.mjs
node tools/act_p0_unit.mjs
node tools/act_p1_unit.mjs
node tools/skills_atom_parity_unit.mjs
node tools/atom_classify_unit.mjs
node tools/atom_stuck_detect_unit.mjs
```

新增：

- `tools/atom_policy_parity_unit.mjs`

必须断言：

- 相同 snapshot 下 atom/act wrapper 返回相同 `ActionResult`；
- `UNSAFE` / `NO_TOOL` / `LIQUID_RISK` / `NO_FLOOR` / `NO_DATA` 原因不变；
- no `bot` object 进入 logic；logic 不 import `mineflayer`/`vec3`；
- 真实 bot action 仍从 agent wrapper 发出。

**提交边界**

- 按 `dig`、`attack`、`tunnel`、`wait` 四个独立提交；
- 一次只切一个 atom 组；
- 输入输出 wrapper 保留，不删除旧公开函数。

**验收门**

- 全量 atom/act 测试通过；
- `skills_atom_parity_unit` 通过；
- 不改 flow/strategy 执行时序。

**回滚**

- 每个 atom 组独立回滚；旧文件保持 self-contained 或 re-export 可切换。

---

### W5.3 Skill manifest / registry / catalog 抽离

**状态（2026-12-04）：下一阶段；manifest/registry/catalog 尚未开始。**

**目标**

先把“技能目录与校验”从运行时执行中剥离，避免后面迁 skill 实现时丢 manifest 和模型可见文档。

**文件**

新增：

- `src/logic/skills/manifest.js`
- `src/logic/skills/registry.js`
- `src/logic/skills/catalog.js`

修改：

- `src/agent/library/composite_registry.js`
- `src/agent/library/skill_library.js`
- `src/agent/library/index.js`

**接口**

```js
validateManifest(manifest)
validateRegistry(entries)
parseSkillArgs(manifest, argString)
listSkills(entries)
buildSkillIndex(docs)
summarizeDoc(doc)
searchSkillNames(query, limit)
```

`agent/library/composite_registry.js` 保留：

- 显式 flow/strategy import；
- 注册项顺序；
- `makeCtx()`；
- `runSkill()`；
- board/deadline/jobBudget 注入。

`skill_library.js` 保留：

- embeddings / always_show cache；
- `getRelevantSkillDocs()`；
- 只把纯 catalog 算法放到 logic。

**测试**

```powershell
node tools/skills_property_guard_unit.mjs
node tools/skills_atom_parity_unit.mjs
node tools/r6_task_end_unit.mjs
node tools/strat_obtain_unit.mjs
node tools/strat_tool_tier_unit.mjs
node tools/strat_first_night_unit.mjs
```

新增：

- `tools/skill_registry_contract_unit.mjs`
- `tools/skill_catalog_fingerprint_unit.mjs`

必须断言：

- 18 个 manifest 的 `name/level/params/timeoutMs/codes` 不变；
- `SKILL_NAMES` 顺序不变；
- `getSkillCatalog()` 文本和 always-show 集合不变；
- `getSkillDocs()` 名称集合不变；
- registry 仍然显式 import，不扫描目录。

**提交边界**

- C1：manifest/args 校验；
- C2：catalog 纯函数；
- C3：`composite_registry` / `skill_library` 接 logic；
- 不移动 flow 执行代码。

**验收门**

- `listSkills()` / `runSkill()` 输出与基线一致；
- 未注册 manifest 启动即失败；
- 未知名、错误参数、错误 timeout 的错误码不变；
- `library/index.js` docs 数量不下降。

**回滚**

- 删除新增 logic registry/catalog 文件，恢复 `composite_registry.js` / `skill_library.js` 原 import；flow 执行未迁移，因此无状态残留。

---

### W5.4 Skills 纯 planning / policy 迁移

这一阶段按低风险领域逐个切，**不按文件行数硬拆**。

#### W5.4a Inventory / materials / reporting

**文件**

- `src/logic/skills/inventory.js`
- `src/logic/skills/materials.js`
- `src/logic/skills/reporting.js`
- `src/agent/library/skills.js`（只改这些函数的 wrapper）

候选函数：

- `checkItems`
- `surveyInventory`
- `checkLoadout`
- `planMaterials`
- `reportStatus`
- 纯 inventory count / missing / item summary helper

**接口**

```js
readInventorySnapshot(bot) -> InventorySnapshot  // agent adapter
checkInventory(required, snapshot) -> { ok, missing, counts }
summarizeInventory(snapshot) -> InventorySummary
planMaterials(required, snapshot) -> MaterialPlan
```

**测试**

- `skills_property_guard_unit.mjs`
- `skills_fakesuccess_unit.mjs`
- 新 `skills_materials_unit.mjs`
- `warehouse_build_unit.mjs` 的 counting 部分

**提交边界**

- 一个 inventory/materials 提交；
- 不碰 storage 实际取/放动作。

**验收门**

- `skills.*` 名称、返回 boolean/Result 语义不变；
- 同一 inventory snapshot 的 material plan JSON 一致；
- 不新增 settings 读取。

#### W5.4b Crafting / smelting planning

**文件**

- `src/logic/skills/crafting.js`
- `src/logic/skills/smelting.js`
- `src/agent/library/skills.js` wrapper

候选：

- recipe/材料解析；
- craft/smelt 前置依赖图；
- furnace status 的纯状态判定；
- 需求数量夹紧。

**接口**

```js
buildCraftPlan(recipe, inputs) -> { ok, steps, missing, code }
buildSmeltPlan({ input, count, fuel }, inventory) -> { ok, batches, fuelNeed, code }
furnacePolicy({ state, deadline, now }) -> { action, code }
```

参数均为纯数据快照；recipe/inventory 读取由 agent adapter 完成。

**保留在 agent**：

- `craftOnce`、`furnaceLoad`、`furnaceCollect`、窗口操作、真实等待。

**测试**

- `act_craft_recipe_unit.mjs`
- `act_craft_limit_unit.mjs`
- `strat_obtain_unit.mjs`
- `strat_first_night_unit.mjs`
- 新 `skills_crafting_plan_unit.mjs`

**提交边界**

- C1 纯 recipe/material plan；
- C2 furnace policy；
- 不把 `act_craft` 整体迁入 logic。

**验收门**

- 缺料、不可制作、超量、超时等 code 不变；
- recipe/材料 plan 不变；
- UI/命令仍看到相同函数名。

#### W5.4c Construction / storage planning

**文件**

- `src/logic/skills/construction.js`
- `src/logic/skills/storage.js`
- `src/agent/library/skills.js` wrapper

候选纯逻辑：

- `Blueprint` 的结构校验；
- blueprint → task 的纯数据转换；
- flat-area / building-site 评分；
- storage layout / chest placement planning；
- material / gap counting。

**接口**

```js
validateBlueprint(blueprint) -> { ok, code, errors }
blueprintToPlacementPlan(blueprint) -> { ok, steps, code }
scoreBuildSite(siteSnapshot) -> { score, reasons, code }
planStorageLayout(itemSnapshot) -> { cells, overflow, code }
```

输入为普通对象/数组；`bot.blockAt`、箱子开窗和真实放置仍在 agent。

**保留在 agent**：

- `placeBlock`、`safePlace`、chest 开窗；
- `buildHouse`、`buildStorageRoom` 的 bot 执行；
- `worldToBlueprint` 的 blockAt 读取。

**测试**

- `warehouse_build_unit.mjs`
- `flow_build_support_unit.mjs`
- `flow_shelter_unit.mjs`
- 新增 `construction_plan_unit.mjs`
- snow/real map smoke 仅作补充

**提交边界**

- C1 blueprint 纯数据；
- C2 storage layout；
- C3 building-site/gap planning；
- 不碰真实放置顺序。

**验收门**

- blueprint bytes/keys/order 不变；
- warehouse layout 坐标、数量和分类不变；
- 不产生新的世界命令；
- 所有真实动作仍经原 atom/act wrapper。

#### W5.4d Combat / mining / tree / placement policies

**文件**

- `src/logic/skills/combat.js`
- `src/logic/skills/mining.js`
- `src/logic/skills/tree.js`
- `src/logic/skills/placement.js`

只迁：

- target eligibility；
- attack cooldown / stop policy；
- tree scan/plan data transformation；
- ore/block name normalization；
- placement preflight / support requirements。

**接口**

```js
classifyTarget(target, policy) -> { ok, code, reason }
planTreeScan(treeSnapshot) -> { roots, order, code }
normalizeBlockNames(names) -> { names, code }
placementPreflight(snapshot) -> { ok, code, reason }
```

所有输入都是快照；扫描、攻击、挖掘和放置仍由 agent wrapper 执行。

**保留在 agent**：

- `attackOnce`、`digBlock`、`placeBlock`、`tunnelStep`；
- rendering/scanning/bot state；
- pathfinder/navigation。

**测试**

- `skills_attack_guard_unit.mjs`
- `skills_property_guard_unit.mjs`
- `flow_mine_orenames_unit.mjs`
- `flow_mine_notool_unit.mjs`
- `flow_build_support_unit.mjs`
- `atom_tunnel` / `test_tunnel.mjs`
- 新 `skills_target_policy_unit.mjs`

**提交边界**

- combat、tree、placement、mining 各自独立提交；
- 每个提交都保留旧 wrapper；
- 不调整真实动作顺序和 timeout。

**验收门**

- `isAttackable` / no-player / entity guard 不变；
- 树 scan 的 root/crown/order 不变；
- placement safe checks 的 code 不变；
- pathfinder 和 executor 不产生第二入口。

**W5.4 回滚策略**

- 4a/4b/4c/4d 每个域各自提交、各自 revert；保留旧 `skills.js` wrapper 作为回退点，不删除原函数，不改变 agent 动作顺序。

---

### W5.5 Flow / Strategy planning 抽离

**目标**

只迁纯 planner / step graph / support policy；真实 flow 执行仍在 agent。

**文件**

新增：

- `src/logic/tasks/flows/plan.js`
- `src/logic/tasks/flows/recipes.js`
- `src/logic/tasks/flows/build.js`
- `src/logic/tasks/strategies.js`

修改：

- `src/agent/library/flow_*.js`
- `src/agent/library/strat_*.js`
- `src/agent/library/composite_registry.js`

**接口**

```js
planFlow(flowName, input, snapshot)
  -> { steps, required, skipped }

executeFlow(bot, steps, ctx, handlers)
  -> ActionResult

planStrategy(strategyName, input, state)
  -> { steps, deps }
```

保留：

- `payload`/args 校验；
- `ctx.board`、`ctx.deadline`、`ctx.jobBudget`；
- `runSteps` 执行和 `onFail` 规则；
- `flow` 的真实 atom handlers。

**测试**

```powershell
node tools/flow_p0_unit.mjs
node tools/flow_p1_unit.mjs
node tools/flow_collect_count_unit.mjs
node tools/flow_mine_orenames_unit.mjs
node tools/flow_mine_notool_unit.mjs
node tools/flow_build_support_unit.mjs
node tools/flow_shelter_unit.mjs
node tools/strat_obtain_unit.mjs
node tools/strat_tool_tier_unit.mjs
node tools/strat_first_night_unit.mjs
node tools/step_runner_unit.mjs
```

**提交边界**

- 每个 flow family 一个提交；
- strategy 单独提交；
- 不一次改多个 flow 的 manifest；
- 不把 `runSkill` 迁出 adapter。

**验收门**

- 18 个 manifest 不变；
- flow plan 步骤 JSON 不变；
- `TIMEOUT` / `INTERRUPTED` / `blocked` 行为不变；
- board/ctx 注入仍有效；
- multi-bot flow 真机 smoke 才能放行。

**回滚**

- 每个 flow family / strategy 提交独立 revert；logic planner 文件可保留但不被调用，执行仍回到原 agent flow。

---

### W5.6 `skills.js` 变 facade

**前提**

W5.4 的至少 inventory/materials/reporting + 一个低风险 domain 已稳定；W5.3 catalog 已稳定。

**文件**

- `src/agent/library/skills.js`
- `src/agent/library/index.js`
- `src/agent/library/skill_library.js`
- `src/logic/skills/index.js`

**接口**

`skills.js` 只保留：

- 原公开函数名；
- 简短 wrapper；
- 原 JSDoc（或由 catalog 生成同名文档）；
- 调用 `logic/skills/**`；
- 注入 bot/world/settings adapters。

禁止：

- `skills.js` 继续承载大段业务；
- 通过 `export *` 把没有 JSDoc 的函数直接暴露给模型；
- 改变 `Object.values(skills)` 的数量或名称；
- 改变 `SkillLibrary.always_show_skills` 的查找。

**测试**

- 新 `skills_facade_contract_unit.mjs`：
  - 99 个导出名集合；
  - 每个 always-show 名字仍能查到精确 doc；
  - `getSkillDocs()` 数量与基线一致；
  - `skill_library.getSkillCatalog()` 文本一致；
  - `SkillLibrary.getRelevantSkillDocs()` 不因 embedding/word overlap 变化而丢失目录。
- `skills_atom_parity_unit.mjs`
- `skills_fakesuccess_unit.mjs`
- `skills_property_guard_unit.mjs`
- `warehouse_build_unit.mjs`

**提交边界**

- 一个 facade 切换提交；
- 这一提交只委托，不迁移新的业务流程；
- 删除旧实现必须另开 cleanup 提交。

**验收门**

- `import * as skills` 的所有调用点无需改动；
- `getSkillDocs()` 数量和名称不变；
- `SKILL_NAMES`、manifest list 不变；
- 真实动作的 timeout/短路径行为不变。

**回滚**

- 恢复旧 `skills.js`，logic 文件可保留但不被调用；
- 不影响 command/agent 的 import。

---

### W5.7 Task adapter / 高风险任务收口

**目标**

在不改变任务协调语义的前提下，把 task policies 与 adapter 完全分离；真实 Task 协调器继续留在 agent。

**文件**

- `src/agent/tasks/task_end_policy.js` → logic re-export
- `src/agent/tasks/wait_for_teammates.js` → logic re-export
- `src/agent/tasks/task_chat.js` → 纯分类 re-export + guard adapter
- `src/agent/tasks/tasks.js` 保持
- `src/agent/tasks/cooking_tasks.js` 保持
- `src/agent/tasks/construction_tasks.js` 仅拆分纯 Blueprint/procedural 后另提交

**接口**

同 W5.1；另加：

```js
installTaskChatGuard(bot, { onBlocked }) // 保留 agent sink adapter
uninstallTaskChatGuard(bot)
```

**测试**

- `r6_task_end_unit.mjs`
- `runtime_survival_unit.mjs`
- `task_pickup_unit.mjs`
- `atom_input_unit.mjs`
- live `probe_flows_live.mjs`
- live multi-bot task smoke

**提交边界**

- task policy 一个提交；
- task sink guard 一个提交；
- blueprint 纯数据一个提交；
- 不把 `Task` / `CookingTaskInitiator` 搬进 logic。

**验收门**

- success/teammates_missing/timeout 的 action 不变；
- 缺同伙绝不 `killAll`；
- slash guard 仍拦截 `bot.chat('/…')`；
- `ALLOW_TASK_CHEATS` 语义不变；
- 多 bot 进程不互相杀掉。

**回滚**

- task policy、sink guard、blueprint 纯数据各自 revert；`Task` / `CookingTaskInitiator` 未被搬移，运行路径可立即回到旧实现。

---

### W5.8 最终验收与清理

**文件**

- 删除 `skills.js` 中已迁走的 helper；
- 保留 compatibility re-export；
- 更新 `library/index.js` docs 说明；
- 更新 `composite_registry` 注释/import 边界；
- 不新增业务行为。

**接口**

- 不新增公开接口；不删除 facade/re-export；只清理已迁走的重复 helper。

**测试**

- 重跑 W5.0 fixture 与 W5.1-W5.7 的专属测试；
- `node tools/unit_all.mjs`、`npm run lint`、`npm run gate`；父仓 `scripts/test-all.ps1`、`scripts/release.ps1 -VerifyOnly`。

**提交边界**

- C1：删除纯 helper 副本；
- C2：删除 adapter 内重复规则；
- C3：文档/注释；
- 最后一次全量门禁。

**验收门**

```powershell
cd E:\我的世界ai\mindcraft
npm run lint
npm run gate
node tools/unit_all.mjs
```

以及父仓：

```powershell
cd E:\我的世界ai
powershell -NoProfile -File scripts/test-all.ps1
powershell -NoProfile -File scripts/release.ps1 -VerifyOnly
```

真实设备：

- 单 bot：采集、挖矿、放方块、合成、熔炼、箱子、树、存储。
- 多 bot：等待同伙、任务结束、缺同伙只摘自己、板单协作。
- 断线：agent 重连、任务恢复、task progress 文件。
- 超时/中断：`INTERRUPTED`、`TIMEOUT`、`NO_REACH`、`BLOCKED`。

**回滚**

- C1/C2/C3 各自 revert；移除 cleanup 提交即可恢复旧 helper，不改 facade 对外契约和真实动作。

---

## 4. 提交顺序（建议）

```text
C0  W5.0 baseline/fingerprint tests                  test only
C1  W5.1 task_end policy                             pure move
C2  W5.1 wait policy                                 pure move
C3  W5.1 task_chat policy                            pure move
C4  W5.2 atom dig/attack policies                    one group at a time
C5  W5.2 atom tunnel/wait policies                   one group at a time
C6  W5.3 manifest/registry validation               pure move
C7  W5.3 catalog/always-show index                  pure move
C8  W5.4a inventory/materials/reporting             low-risk skills
C9  W5.4b crafting/smelting planning                low-risk skills
C10 W5.4c construction/storage planning             pure planning
C11 W5.4d combat/mining/tree policies               pure policies
C12 W5.5 flow/strategy planners                     one family per commit
C13 W5.6 skills.js facade                           compatibility switch
C14 W5.7 task adapters/final cleanup                task layer
C15 W5.8 final deletion/docs/gates                  no behavior
```

每个提交必须有：

- 迁移前后 fixture diff；
- 旧公开 import 仍需成功；
- 失败可单文件回滚；
- 不在同一提交既改纯函数又改真实动作顺序。

---

## 5. 测试矩阵

### 5.1 纯逻辑

- `skills_facade_fingerprint_unit.mjs`
- `skills_import_graph_unit.mjs`
- `task_end_policy_fingerprint_unit.mjs`
- `wait_policy_unit.mjs`
- `task_chat_policy_unit.mjs`
- `atom_policy_parity_unit.mjs`
- `skill_registry_contract_unit.mjs`
- `skill_catalog_fingerprint_unit.mjs`
- `skills_materials_unit.mjs`
- `skills_crafting_plan_unit.mjs`
- `construction_plan_unit.mjs`
- `skills_target_policy_unit.mjs`

必须检查：

- logic 不 import `agent/**` / `mindcraft/**` / `mineflayer` / `vec3` bot；
- 纯函数不读取 `settings.js`、文件、SQLite 或 socket；
- `ActionResult` 的 `ok/code/message/data` 一致；
- event 只在 adapter 写出，logic 返回 event descriptor。

### 5.2 现有回归

```powershell
node tools/skills_property_guard_unit.mjs
node tools/skills_fakesuccess_unit.mjs
node tools/skills_attack_guard_unit.mjs
node tools/skills_atom_parity_unit.mjs
node tools/step_runner_unit.mjs
node tools/atom_all.mjs
node tools/act_p0_unit.mjs
node tools/act_p1_unit.mjs
node tools/flow_p0_unit.mjs
node tools/flow_p1_unit.mjs
node tools/strat_obtain_unit.mjs
node tools/strat_tool_tier_unit.mjs
node tools/strat_first_night_unit.mjs
node tools/r6_task_end_unit.mjs
node tools/runtime_survival_unit.mjs
node tools/warehouse_build_unit.mjs
```

### 5.3 真实设备

不能只靠 fake bot 的部分：

- `probe_flows_live.mjs`
- `e2e_first_contact_live.mjs`
- 单 bot 采集/挖矿/放置/合成/熔炼
- 箱子/仓库/蓝图/大型建造
- 多 bot 任务等待、board 协作、任务结束
- `!stop` 中断时的键释放和动作停止
- 断线重连后的 task/flow 恢复
- 服务器延迟、区块未加载、客户端拉回

---

## 6. 真机风险与不能一次迁完的部分

| 风险 | 原因 | 处理 |
|---|---|---|
| `skills.js` 6255/99 导出 | 巨量 fan-out，JSDoc 和模型 catalog 都依赖它 | 只做 facade/薄 wrapper，按域迁 |
| `act_*` / `atom_*` 直接持有 bot | 不是纯函数，真实物理/输入/窗口 | 只迁 predicate/policy，动作留 adapter |
| `flow_*` / `strat_*` 执行世界 | 有 timeout、count、inventory、board、ctx | 只迁 planner；执行保留并做 live baseline |
| `tasks.js` 进程收尾 | `killAll`/`cleanKill` 是多进程安全边界 | task policy 可迁，coordinator 不迁 |
| `cooking_tasks` 27 处世界命令 | /fill、/kill、/clear 等真实副作用 | 保留 agent，只抽纯分类/校验 |
| `construction_tasks` world read | 蓝图/方块读取需真实世界 | Blueprint 纯数据后可迁，world adapter 留下 |
| `skills.js` JSDoc 由 `toString()` 生成 | re-export/包装可能导致文档丢失 | W5.0 冻结 catalog；W5.6 做 facade contract |
| `settings.js` 顶层配置 | 纯 logic 不能直接读 settings | adapter 注入 delay/config |
| pathfinder/executor | W4 行为未完全稳定前不能重写移动 | skills 导航函数继续保持 adapter，复用 W4 service/核心 |
| `ctx`/`board`/`deadline` 注入 | composite registry 现有生产链依赖 | manifest/runSkill 注入行为不变 |
| slash guard | task 命令 sink 一旦漏掉可能执行 `/op` | 保留 bot.chat sink wrapper，纯 classifier 单独迁 |

**不可一次迁完的明确清单：**

1. `skills.js` 全文件；
2. `act_swim` / `act_climb` / `act_pillar` / `act_step` 的实际控制；
3. `flow_mine` / `flow_build` / `flow_store` / `flow_collect` 的执行循环；
4. `flow_follow` 的 player tracking 和 pathfinder；
5. `tasks.js` 的 `Task` 协调器；
6. `cooking_tasks` 的世界搭建；
7. `construction_tasks` 的 worldToBlueprint / 真实建造；
8. 多 bot 的 `killAll` / `cleanKill` 策略；
9. 任何依赖 `mineflayer` bot 实例、real inventory、real blockAt 的函数。

---

## 7. ADR-0002 兼容检查

### 允许

```text
agent/library/skills.js       -> logic/skills/**
agent/library/act_*.js        -> logic/atoms/**
agent/tasks/task_*.js         -> logic/tasks/**
logic/skills|atoms|tasks      -> model/** + api/** + dao/** + service/**
```

### 禁止

```text
logic/skills|atoms|tasks -> agent/**
logic/skills|atoms|tasks -> mindcraft/**
logic/skills|atoms|tasks -> controller/**
controller -> logic/skills|atoms|tasks
service -> logic/skills|atoms|tasks
```

说明：

- W5 **不需要新增 HTTP/socket API**；skills/task 是 agent 本地能力，不是控制面协议；
- 只有未来出现远程执行代理时，才在 `service/` 和 `api/` 增加跨进程接口；
- `composite_registry` 的 manifest 是 agent 内部技能目录，不放进 `api/index.js`；
- 需要文件/SQLite 的任务数据才走 `dao/`；纯策略不碰 I/O；
- `ActionResult` 和错误码保持单一真相，不要在 logic 重复一套。

---

## 8. 最小可执行顺序

如果只允许先做 W5 的第一刀，执行：

```text
1. W5.0 冻结 skills/catalog/manifest/action fingerprints
2. W5.1 task_end_policy + wait_for_teammates + task_chat 纯分类
3. W5.2 atom wait/tunnel/dig/attack 纯 policy
4. W5.3 composite manifest/registry/catalog 纯逻辑
5. W5.4a inventory/materials/reporting
6. W5.8 小范围清理
```

在 W5.4a 全部通过之前，不要：

- 把 `skills.js` 改成空 facade；
- 删除旧函数；
- 改 `flow_*` / `strat_*` 的 manifest；
- 改 `tasks.js` 的 kill/clean 行为；
- 把 bot action 搬进 logic。

---

## 9. 最终完成定义

W5 完成必须同时满足：

- `skills.js` 只保留 facade/wrapper，业务规则不在其中；
- `logic/skills`、`logic/atoms`、`logic/tasks` 通过分层 lint；
- `skills.*` 公开 API、`getSkillDocs()`、`SKILL_NAMES`、18 个 manifest 全部不变；
- 纯逻辑无 bot、mineflayer、filesystem、SQLite、settings 直接依赖；
- 现有 skills/atom/flow/strategy/task 测试全绿；
- 真实单 bot / 多 bot / 断线 / 超时 / 中断验证通过；
- 每个阶段可单独 revert，且没有新旧两套写路径。
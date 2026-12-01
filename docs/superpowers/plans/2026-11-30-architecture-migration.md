# 架构迁移战役 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` for independent domain work and `superpowers:executing-plans` for wave-level integration. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 在不改变现有用户行为的前提下，把核心运行时从历史目录逐步迁入 `api/controller/service/logic/dao/model` 六层，最终让历史目录只保留兼容入口或彻底删除。

**Architecture:** 使用绞杀者模式（strangler）：先给现有真实协议补契约，再通过兼容 adapter 把入口切到 service，随后把业务规则和 SQL 分别下沉到 logic/dao，最后删除旧实现。每个域只有一个写路径，任何阶段都不允许新旧实现同时写同一份状态。

**Tech Stack:** Node.js ESM、zod、SQLite `node:sqlite`、socket.io、Vue 3、Vite、PowerShell 5.1/pwsh。

**Spec:** `docs/arch/00-分层设计.md`、`docs/adr/ADR-0002-后端分层与service双形态.md`、`docs/adr/ADR-0001-联邦身份与本地状态所有权.md`。

## Global Constraints

- Node.js 必须 `>=22`；禁止新增第三方依赖。
- `web/**` 保持 LF；PowerShell 文件保持兼容 Windows PowerShell 5.1。
- 同一 GitHub 仓库承载父子两套历史：父仓远端分支必须带 `-panel` 后缀，子仓分支不得复用父仓远端名。
- 每个波次都必须形成可回滚提交；禁止一个 commit 同时重写多个域。
- 迁移前一域时只允许一个写路径；兼容层可以读旧实现，但不能让新旧实现同时写状态。
- SQL 只能落在 `src/dao/**`；controller 不得 import logic/dao；service 不得 import logic/dao。
- 每个波次结束必须通过：`node tools/gen_api_types.mjs --check`、相关专项测试、`scripts/test-all.ps1`。
- 任何 `web/src/**` 改动都必须重建 `mindcraft/web-dist` 并重新 stamp `compat.lock.json`。
- 真机行为未验证的路径不得标记为完成。

---

## Migration Matrix

| 波次 | 域 | 当前真相 | 目标位置 | 行为护栏 | 删除/退出条件 |
|---|---|---|---|---|---|
| W0 | 交付基线 | `compat.lock.json` + 手工双仓 | CI + 锁 + 统一测试 | `test-all.ps1` | 远端 CI 绿，父子远端分支可复现 |
| W1 | board | `board_store.js` / `board_server.js` | `controller/board_controller.js` → `service/board.js` → `logic/board/**` → `dao/board.js` | `board_*_unit.mjs`、`board_cmd_unit.mjs` | `board:list/get/set-state` 全走六层；后续再收写事件 |
| W2 | panel job/control | `panel_job_server.js`、`mindserver.js` 控制面 | `controller/*_controller.js` + `logic/job/**` | `panel_job_unit.mjs`、控制面回归 | `job:*` 契约齐全；控制面 handler 不再含业务分支 |
| W3 | identity/config/federation | `identity_store.js`、`config_center.js`、`federation.js` | `logic/identity/**`、`logic/config/**`、`logic/federation/**` | identity/federation/config 单测 | 所有读写经 service；文件锁和单一写者语义不变 |
| W4 | terrain/navigation | `terrain3d.js`、`executor.js`、`path_3d.js` | `logic/terrain/**`、`logic/navigation/**` | terrain/path/nav 单测 + 真机 | relay 和 terrain 查询走 service；导航行为指纹一致 |
| W5 | skills/atoms/tasks | `skills.js`、`agent/library/**` | `logic/skills/**`、`logic/tasks/**`、原子动作 worker | 全部 flow/atom/task 单测 | `skills.js` 降到薄门面或删除；技能注册不改协议 |
| W6 | infra/process | `mindserver.js`、`process/**`、`models/**`、`utils/**` | `infra/**` + composition root | proc/preflight/unit_all | `mindserver.js` 只做装配；生命周期和存储有单一 adapter |
| W7 | web contract cleanup | `types.ts` 手写扩展、store 内联类型 | 生成类型 + 少量 UI-only 类型 | `vue-tsc` + web test runner | 核心事件无手写响应类型；`web-dist` 重建并锁死 |
| W8 | final migration | 历史目录剩余兼容壳 | 删除旧实现 | `release-gate.ps1` + 真机多 bot | 六层覆盖核心运行时；旧目录只剩明确兼容入口或为空 |

---

## W0: Delivery Baseline

**Files:**
- Modify: `.github/workflows/ci.yml`
- Verify: `scripts/test-all.ps1`, `scripts/compat-lock.mjs`

**Interfaces:**
- Consumes: `compat.lock.json` 的 `mindcraft.commit`。
- Produces: 可在 GitHub Actions 复现的 Windows 测试基线。

- [ ] **Step 1: 推子仓分支**

```powershell
git -C mindcraft push -u mine codex/p1-board-contract
```

- [ ] **Step 2: 推父仓分支（远端名必须带 -panel）**

```powershell
git push -u origin HEAD:codex/p1-board-contract-panel
```

- [ ] **Step 3: 让 Windows CI 只安装测试所需依赖**

CI 不跑图形 viewer，`gl/canvas` 的 native install script 在 Windows Node 24 没有预编译包。安装步骤使用：

```powershell
npm ci --ignore-scripts
npx --no-install patch-package
node tools/verify_patches.mjs
```

- [ ] **Step 4: CI 变绿**

Run: `gh run watch <run-id> --exit-status`

Expected: `Windows / full local gate` 成功，`scripts/test-all.ps1` 在 CI 中通过。

- [ ] **Step 5: 提交 CI 修复**

```powershell
git add .github/workflows/ci.yml
git commit -m "ci: skip native viewer install scripts on Windows"
git push origin HEAD:codex/p1-board-contract-panel
```

---

## W1: Complete Board Read/Write Boundary

**Goal:** 把 `board:list`、`board:get`、`board:set-state` 从 `board_server.js` 的旧业务路径迁到六层，同时保持现有 socket 协议和状态机行为不变。

**Files:**
- Create: `src/logic/board/mapper.js`
- Create: `src/logic/board/runtime.js`
- Modify: `src/logic/board/local.js`
- Modify: `src/service/board.js`
- Modify: `src/controller/board_controller.js`
- Modify: `src/agent/library/board_server.js`
- Modify: `src/mindcraft/mindserver.js`
- Modify: `src/dao/board.js`
- Modify: `src/model/dto/board_dto.js`
- Test: `tools/board_mapper_unit.mjs`
- Test: `tools/board_service_unit.mjs`
- Test: `tools/board_controller_unit.mjs`
- Test: `tools/board_runtime_unit.mjs`

**Interfaces:**
- `createLocalBoardImpl({ getHandle, now })` 返回：
  - `listJobs(query) -> Promise<{ jobs: BoardJobView[], scope: BoardScope }>`
  - `getJob(id) -> Promise<BoardJobView | null>`
  - `setState({ id, state, reason, attemptSeq }) -> Promise<{ ok: true, job: BoardJobView } | { ok: false, code: string, reason: string }>`
  - `countJobs() -> Promise<Record<string, number>>`
- `runtime.js` 导出：
  - `bindBoardHandle(handle): void`
  - `getBoardHandle(): { db, ... }`
  - `unbindBoardHandle(): void`
- `controller/board_controller.js` 只负责 zod 校验、调用 service、把错误映射为协议结果。

### Task W1.1: 抽出纯 board mapper

**Files:**
- Create: `src/logic/board/mapper.js`
- Modify: `src/agent/library/board_store.js`
- Test: `tools/board_mapper_unit.mjs`

- [x] **Step 1: 写失败测试**

断言 `mapBoardRow()` 对以下输入与旧 `rowToJob()` 输出逐字段一致：

```js
const row = {
  id: 'j_1', kind: 'personal', parentId: null, title: 'mine',
  skill: 'mine', args: '{"block":"oak_log"}', why: null, priority: 5,
  source: 'test', assignee: null, requires: null, claims: '[]',
  state: 'ready', attempts: 0, maxAttempts: 3, lease_owner: null,
  lease_until: null, progress: '{"count":1,"want":3}', checkpoint: null,
  result: null, interrupted: null, notBefore: null, repeat_ms: null,
  dependsOn: null, createdAt: 1, updatedAt: 2,
};
```

- [x] **Step 2: 运行测试确认失败**

Run: `node tools/board_mapper_unit.mjs`

Expected: `mapBoardRow is not defined`。

- [x] **Step 3: 实现 mapper**

把 `rowToJob`、`safeParse`、`mergeProgress` 的纯数据部分迁入 `mapper.js`；`board_store.js` 暂时 re-export 同一函数，保证旧调用不变。

- [x] **Step 4: 运行测试**

Run: `node tools/board_mapper_unit.mjs`

Expected: PASS。

### Task W1.2: 增加 board handle runtime

**Files:**
- Create: `src/logic/board/runtime.js`
- Modify: `src/mindcraft/mindserver.js`
- Test: `tools/board_runtime_unit.mjs`

- [x] **Step 1: 写失败测试**

断言：

- 未绑定时 `getBoardHandle()` 抛 `BOARD_HANDLE_NOT_READY`
- `bindBoardHandle(handle)` 后可读
- 重复绑定同一对象幂等
- 重复绑定不同对象抛错
- `unbindBoardHandle()` 后又变成未就绪

- [x] **Step 2: 在 `mindserver.js` 打开 board 后绑定**

```js
const boardHandle = openBoard(boardDir);
bindBoardHandle(boardHandle);
```

进程退出前调用 `unbindBoardHandle()`。

- [x] **Step 3: 运行测试**

Run: `node tools/board_runtime_unit.mjs`

Expected: PASS。

### Task W1.3: 扩展 DAO 查询

**Files:**
- Modify: `src/dao/board.js`
- Test: `tools/board_dao_query_unit.mjs`

- [x] **Step 1: 写失败测试**

覆盖：

- `states: []` 不追加过滤
- `states: ['ready','claimed']` 参数化 `IN`
- `assignee`
- `claimableFor` => `(assignee IS NULL OR assignee = ?)`
- `skill`
- `openOnly`
- `limit` 有界
- `countJobsByState()` 返回所有 9 个状态的 0 值

- [x] **Step 2: 在 DAO 实现参数化查询**

新增 `queryJobRows(handle, query)` 和真实 `countJobsByState(handle)`；禁止逻辑层拼 SQL。

- [x] **Step 3: 运行测试**

Run: `node tools/board_dao_query_unit.mjs`

Expected: PASS。

### Task W1.4: 实现 board local service

**Files:**
- Modify: `src/logic/board/local.js`
- Modify: `src/service/board.js`
- Modify: `src/model/dto/board_dto.js`
- Test: `tools/board_service_unit.mjs`

- [x] **Step 1: 写失败测试**

使用临时 SQLite board，验证：

- `listJobs({ scope:'all', limit:200 })` 返回 `{jobs, scope:'all'}`
- `scope:'claimable'` 同时包含共享单与本 bot 单
- `getJob(id)` 命中/未命中
- `setState({id,state:'cancelled'})` 返回更新后的 job
- `countJobs()` 含所有状态 0 值

- [x] **Step 2: 定义 service 方法清单**

```js
export const BOARD_METHODS = Object.freeze([
  'listJobs', 'getJob', 'setState', 'countJobs',
]);
```

- [x] **Step 3: 实现 local service**

`logic/board/local.js` 使用 `runtime.getBoardHandle()`、`dao.queryJobRows()`、`mapper.mapBoardRow()` 和现有状态机纯函数；不得 import `agent/library/**`。

- [x] **Step 4: 运行测试**

Run: `node tools/board_service_unit.mjs`

Expected: PASS。

### Task W1.5: 实现 controller 适配

**Files:**
- Modify: `src/controller/board_controller.js`
- Test: `tools/board_controller_unit.mjs`

- [x] **Step 1: 写失败测试**

验证：

- 非法 scope/limit/state 在 controller 层被拒为 `BAD_REQUEST`
- 合法 list/get/set-state 调用 service
- service 抛错映射为 `INTERNAL`
- 成功/失败 union 形状符合 `api/board.js`

- [x] **Step 2: 实现 handleListJobs / handleGetJob / handleSetState**

controller 不直接访问 SQLite，不 import logic/dao。

- [x] **Step 3: 运行测试**

Run: `node tools/board_controller_unit.mjs`

Expected: PASS。

### Task W1.6: 把真实 board_server 切到 controller

**Files:**
- Modify: `src/agent/library/board_server.js`
- Test: `tools/board_cmd_unit.mjs`
- Test: `tools/board_contract_unit.mjs`

- [x] **Step 1: 先写接线断言**

断言 `board_server.js` 的三个 handler 都调用 controller：

```js
handleListJobs
handleGetJob
handleSetState
```

- [x] **Step 2: 保留协议适配，删除重复业务**

handler 只做：

- 从 socket 构造 deps/context
- 调 controller
- `ack(cb, result)`
- 副作用的 `changed()` 保持在协议边界

- [x] **Step 3: 跑全链路 board 测试**

Run:

```powershell
node tools/board_contract_unit.mjs
node tools/board_cmd_unit.mjs
node tools/unit_all.mjs board
```

Expected: 全绿。

### Task W1.7: 收口与删除旧分支

**Files:**
- Modify: `src/agent/library/board_store.js`
- Modify: `src/agent/library/board_server.js`
- Docs: `docs/arch/p0-contract.md`

- [x] **Step 1: 删除已被 service/controller 取代的重复函数**
- [x] **Step 2: 只保留兼容 façade，不允许双写**
- [x] **Step 3: 更新契约文档**
- [x] **Step 4: 执行完整门禁**

Run:

```powershell
powershell -NoProfile -File scripts/test-all.ps1
powershell -NoProfile -File scripts/release.ps1 -VerifyOnly
node scripts/compat-lock.mjs --verify
```

Expected: 三者全绿。


### Task W1.8: 追加收口 board:add

**Files:**
- Create: `src/logic/board/add.js`
- Modify: `src/api/board.js`, `src/api/index.js`, `src/controller/board_controller.js`, `src/service/board.js`, `src/logic/board/local.js`, `src/logic/board/remote.js`, `src/agent/library/board_server.js`, `src/agent/library/board_store.js`
- Test: `tools/board_add_route_unit.mjs`, `tools/board_add_guard_unit.mjs`, `tools/board_contract_unit.mjs`, `tools/board_controller_unit.mjs`, `tools/board_service_unit.mjs`

- [x] `board:add` 经 `controller → service → logic/board/add.js → dao` 落库
- [x] adapter 保留技能/参数校验、身份、限流与未终结单上限
- [x] 契约、生成类型、spy-service 接线测试与真实全链路测试补齐
- [x] 全量 `scripts/test-all.ps1` 通过

---

## W2: Panel Job and Control Plane

> **2026-11-30 状态：W2A/W2B 已完成**：`job:*` 契约、job service/runtime/controller、`agent_control` service 与 composition-root 绑定均已落地；
> 下一步只做 W2C 的产物/锁/全量门禁和后续波次，不要把 W3-W8 标成完成。

**Target files:** `src/controller/panel_job_controller.js` (new), `src/service/job.js` (new), `src/logic/job/**` (new), `src/agent/library/panel_job_server.js`, `src/mindcraft/mindserver.js`.

**Contract events:** `job:list`, `job:stop`, `job:retry`, `job:state`, `start-agent`, `stop-agent`, `restart-agent`, `destroy-agent`.

**Exit criteria:**

- 所有 `job:*` 都有 request/response schema。
- controller 只依赖 service。
- `panel_job_server.js` 不再包含状态机。
- `panel_job_unit.mjs`、控制面回归、`test-all` 全绿。

## W3: Identity, Config, Federation

> **2026-11-30 状态：W3a 已完成**：面板 identity 的 7 条事件、config 的 HTTP GET/PUT、federation 的 10 条 socket 事件均已走
> `controller → service → logic`；契约已登记，federation 写路径只是 service 对旧密码学/SQL/TOFU 的行为等价委托。
>
> **2026-11-30 状态：W3b 已完成**：agent 的 `!claim` / `!recover` 已改为
> `identity-claim` / `identity-recover` RPC；mindserver 只从已认证 agent 凭据 + 当前通道推导 agentName，
> agent 不再直接写身份/人表文件，只保留本进程内存态 `recordClaim` 以让离线 session 立即生效。
> federation 的四个 reader 现在真正遵守 `readOnly:true`：缺库不建目录/数据库，查询用只读句柄并及时关闭。
>
> **2026-11-30 状态：W3c 已完成**：`!invite` / `!revoke` 的白名单动作仍由 agent 的 RCON 出口执行，
> 但白名单成功后的 people 写入已改为 `identity-record-invite` / `identity-record-revoke` RPC。
> mindserver 会重新校验操作者是否是该 agent 的 owner，再执行唯一的 people 写路径；agent 命令层已不再 import 或调用
> `mutatePeople` / `ensurePerson` / `findPerson`。至此 W3 的 people 文件写者也只允许 mindserver。

**Target files:** `src/logic/identity/**`, `src/logic/config/**`, `src/logic/federation/**`, `src/dao/identity.js`, `src/dao/config.js`, controllers for identity/config/federation.

**Constraint:** 保持 ADR-0001 的单一写者和本地状态所有权；文件锁、CAS、凭据脱敏不得改变。

**Exit criteria:**

- 身份码、绑定、解绑、恢复、联邦访问全部走 service。
- controller 不含文件路径拼接和业务分支。
- 相关 schema 进入 `EVENT_SCHEMAS` 和 `SCHEMAS`。

## W4: Terrain and Navigation

> **2026-12-01 状态：W4a-W4f 已完成；W4g 安全项已通过，主世界 S2 仍未达标。**
> request-terrain 已走 controller -> terrain service -> runtime forwarding；agent get-terrain 的视图组装已下沉到
> logic/terrain/agent.js；失败记忆的 key 不一致已修复并由合成地形单测锁定。
> terrain DAO/scan/read/fail、navigation 纯核心和 executor 策略已落地并通过离线与真实地图指纹；
> 隔离服 firstnight **55/55**（含真实面板 request-terrain base64），w4g 隧道/攀爬/深水 **27/27**。
> 主世界 S3 受控平台曾 9/9；S2 带 64 dirt 复跑仍为 **7/8 TIMEOUT**，且真实水岸仍有 swim 超时，W4 未完成。

**Target files:** `src/logic/terrain/**`, `src/logic/navigation/**`, `src/dao/terrain.js`, `src/controller/relay_controller.js`.

**Exit criteria:**

- `request-terrain` / `get-terrain` 只经 controller/service。
- 地形扫描失败、缓存、失败点写入行为不掉。
- nav/path/terrain 离线测试和真机测试一致。

## W5: Skills, Atoms, Tasks

> **2026-11-30 状态：W5.0 基线冻结与 W5.1 task policy 已完成；执行计划见 `docs/superpowers/plans/2026-11-30-w5-skills-atoms-tasks.md`。W5.2+ 待执行。**

**Target files:** `src/logic/skills/**`, `src/logic/tasks/**`, `src/logic/atoms/**`; `src/agent/library/skills.js` becomes façade.

**Exit criteria:**

- `skills.js` 不再包含 5000+ 行业务。
- flow/atom/task 依赖方向由 lint 覆盖。
- 现有技能名和 manifest 不变。

## W6: Infra and Process

**Target files:** `src/infra/**`, `src/process/**`, `src/mindcraft/mindserver.js`, `src/mindcraft/mindcraft.js`, `src/models/**`, `src/utils/**`.

**Exit criteria:**

- `mindserver.js` 是 composition root + protocol adapters，不承载业务。
- process lifecycle、SQLite handle、socket、HTTP、文件锁各有单一 adapter。
- 进程停止/重启/孤儿回收测试全绿。

## W7: Web and Contract Cleanup

**Files:** `web/src/api/types.ts`, `web/src/stores/**`, `mindcraft/tools/gen_api_types.mjs`, `mindcraft/web-dist/**`.

**Exit criteria:**

- 核心事件无手写 transport interface。
- `refreshNightBoard()` / `refreshNight()` 使用 `BoardListResponse`。
- `vue-tsc`、web unit runner、`web-dist` manifest 全绿。
- `compat.lock.json` 已重新 stamp。

## W8: Final Gate

- [ ] `scripts/test-all.ps1`
- [ ] `release.ps1 -VerifyOnly`
- [ ] `release-gate.ps1`
- [ ] Docker compose smoke
- [ ] 真机单 bot
- [ ] 真机多 bot 并发
- [ ] 断线重连 / 租约过期 / 进程重启
- [ ] 搜索历史目录残留：`rg "agent/library|mindcraft/mindserver" src/controller src/service src/logic`

Expected: 无业务直连；剩余命中只能是兼容入口或注释。

---

## Self-Review

- 覆盖性：W1 已细化到文件、接口、测试与提交；W2-W8 有明确目标、文件范围和退出条件。
- 无占位符：未使用 TBD/TODO；每个波次都有可执行验证。
- 类型一致性：W1 使用 `BoardJobView`、`BoardListRequest`、`BoardListResponse`、`BoardSetStateRequest`、`BoardSetStateResponse`，与已生成契约一致。
- 迁移纪律：每波只允许一个写路径，旧实现只能在切换完成前作为兼容读取路径。

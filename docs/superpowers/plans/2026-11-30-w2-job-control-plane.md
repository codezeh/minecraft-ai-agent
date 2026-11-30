# W2 Panel Job and Agent Control Plane Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` from `docs/superpowers/plans/2026-11-30-architecture-migration.md`; execute tasks in order and do not mark a task complete until its test step passes.

**Goal:** 把 `job:*` 面板作业协议和 `start-agent/stop-agent/restart-agent/destroy-agent` 控制面从历史 adapter/内联分支收口到 `controller → service → logic`，同时保持现有 socket 协议、权限、限流、幂等、超时和进程生命周期语义不变。

**Architecture:** W2 分为两个可独立回滚的切片。W2A 先把无服务端持久化的 panel job 转发链做成 controller + service + stateless logic；W2B 再把四个 agent 生命周期动作下沉到 `agentControl` service，compose root 只负责注册运行期依赖。`panel_jobs.js` 仍然是 agent 进程内的作业真相，服务端不新增作业表。

**Tech Stack:** Node.js ESM、socket.io、zod、现有 `service/registry.js`、PowerShell 5.1/pwsh、Vue 3 类型生成器。

**Spec:** `docs/superpowers/plans/2026-11-30-architecture-migration.md` 的 W2；`docs/adr/ADR-0002-后端分层与service双形态.md`；`docs/arch/00-分层设计.md`。

## Global Constraints

- 不改变现有 socket 事件名、参数顺序和 ack 字段；旧客户端必须继续可用。
- `job:*` 面板事件只允许 `ROLE_PANEL`；`job:state` 只允许 `isAgentIdentity(socket)` 的 agent 连接。
- panel job 状态机仍只存在于 agent 侧 `src/agent/library/panel_jobs.js`；服务端不得缓存作业列表。
- `CONTROL_CODE` 的错误码仍由 `mindcraft/mindserver.js` 注入，不在新 logic 中写第二份字面量码表。
- `start-agent/stop-agent/restart-agent/destroy-agent` 的 `idempotentHandler`、限流、`knownAgent`、`PANEL_ONLY` 语义不得退化为“只要 controller 能调 service 就算通过”。
- `create-agent`、`stop-all-agents`、identity/config/federation 不在 W2 本切片内；不得顺手重写。
- 任何 web contract 变更都要重新生成 `web/src/api/types.gen.ts`、重建 `mindcraft/web-dist`，再 stamp `compat.lock.json`。
- 每完成一个 Task 先跑对应专项测试并提交；W2A 全绿后才开始 W2B。
- 全部测试必须从 `E:\我的世界ai` 或 `E:\我的世界ai\mindcraft` 的明确工作目录执行，不把父子仓路径混用。

## Current Facts / Boundaries

- `mindcraft/src/agent/library/panel_job_server.js` 当前同时承担：socket 参数拆分、面板角色闸门、限流、目标 agent 查找、向 agent 转发、5 秒超时、`job:state` 身份判断和 `job:changed` 广播。
- `mindcraft/src/agent/library/panel_jobs.js` 是 agent 子进程内的作业登记处；`job:list/stop/retry` 的 agent 端真实处理在 `src/agent/mindserver_proxy.js:690-830`。
- `panel_job_protocol.js` 的状态名、命令分类和 job id 规则是纯叶子，但目前仍放在 `agent/library`；新的 `api/jobs.js` 和 `logic/job/**` 不能反向依赖历史目录。
- `agents_controller.js` 已经有四个生命周期 handler，但业务动作仍内联调用 `mindcraft.startAgent/stopAgent/destroyAgent`，并有大量 source-text guard 依赖这些字符串。
- `idempotentHandler` 已定义在 `mindserver.js`，负责 requestId 回放；本计划保留它在 controller 外层，不把幂等表搬进 service。
- `agent_connections` 是 mindserver 模块状态；不能把它搬成全局单例 service。应由 `createMindServer` 在 composition root 注入 `agentControl` 实现。

## File Map

### W2A: panel job

- Create: `src/model/entity/panel_job.js` — pure state/id/command protocol, moved from legacy leaf.
- Modify: `src/agent/library/panel_job_protocol.js` — compatibility re-export only.
- Create: `src/api/jobs.js` — zod request/response/frame schemas.
- Modify: `src/api/index.js` — register `job:*` in `EVENT_SCHEMAS` and `SCHEMAS`.
- Create: `src/service/job.js` — facade methods.
- Create: `src/logic/job/wire.js` — wire whitelist and frame validation.
- Create: `src/logic/job/runtime.js` — bound connections/knownAgent/io/timeout dependencies.
- Create: `src/logic/job/forward.js` — exactly-once forwarding with timeout.
- Create: `src/logic/job/wire.js` — whitelist frame projection.
- Create: `src/logic/job/local.js` — stateless service implementation using runtime + forward.
- Create: `src/logic/job/remote.js` — explicit not-implemented stub for remote deployment.
- Modify: `src/logic/assemble.js` — register local/remote job implementation.
- Create: `src/controller/panel_job_controller.js` — handler functions for protocol policy and error mapping.
- Modify: `src/agent/library/panel_job_server.js` — thin attach wrapper + compatibility exports.
- Test: `tools/job_protocol_entity_unit.mjs`, `tools/job_contract_unit.mjs`, `tools/job_service_unit.mjs`, `tools/panel_job_controller_unit.mjs`.
- Modify test: `tools/panel_job_unit.mjs`.

### W2B: agent control

- Create: `src/service/agent_control.js` — facade methods `start`, `stop`, `restart`, `destroy`.
- Create: `src/logic/agent_control/local.js` — lifecycle behavior with injected supervisor/connection runtime.
- Create: `src/logic/agent_control/remote.js` — explicit not-implemented stub if remote mode reaches it.
- Modify: `src/controller/agents_controller.js` — keep validation/rate/role/idempotency, call service.
- Modify: `src/mindcraft/mindserver.js` — register `agentControl` implementation at composition root and pass `agentNameOfSocket` to panel job adapter; do not move handler bodies back.
- Test: `tools/agent_control_service_unit.mjs`.
- Modify test: `tools/control_plane_guard_unit.mjs`, `tools/control_plane_r6_unit.mjs`, `tools/api_contract_demo.mjs` where their source-location assertions move.
- Update: `docs/arch/p0-contract.md` and the parent migration plan W2 status only after the full gate passes.

## Interfaces

### Pure protocol

`src/model/entity/panel_job.js` exports:

```js
export const JOB_STATE = Object.freeze({ ACCEPTED: 'accepted', RUNNING: 'running', SUCCEEDED: 'succeeded', FAILED: 'failed', CANCELLED: 'cancelled' });
export const TERMINAL_STATES = Object.freeze([JOB_STATE.SUCCEEDED, JOB_STATE.FAILED, JOB_STATE.CANCELLED]);
export const JOB_ID_RE = /^job-[0-9a-z][0-9a-z-]{3,47}$/;
export const MAX_JOBS = 200;
export const SIDE_EFFECT_COMMANDS = Object.freeze([ /* copied verbatim */ ]);
export const NOT_SIDE_EFFECT_COMMANDS = Object.freeze([ /* copied verbatim */ ]);
export function classifyPanelMessage(message) { /* copied verbatim */ }
export function newJobId(now = Date.now()) { /* copied verbatim */ }
```

`panel_job_protocol.js` becomes:

```js
export * from '../../model/entity/panel_job.js';
```

This preserves every existing import while making API/logic layer legal.

### Job API

`src/api/jobs.js` exports `JobState`, `JobFrame`, `JobListRequest`, `JobListResponse`, `JobStopRequest`, `JobStopResponse`, `JobRetryRequest`, `JobRetryResponse`, `JobStateRequest`, and `JobChangedPayload`.

`JobFrame` requires only `id`; `state` is optional because the current `jobWireFrame()` only requires an id. Keep the rest loose:

```js
export const JOB_STATES = Object.freeze(['accepted', 'running', 'succeeded', 'failed', 'cancelled']);
export const JobState = z.enum(JOB_STATES);
export const JobFrame = z.looseObject({ id: z.string().min(1), state: JobState.optional() });
```

The tuple schemas model positional socket arguments. They stay compatible with old edge inputs; the controller normalizes/truncates before parsing:

```js
export const JobListRequest = z.tuple([z.string(), z.looseObject({ limit: z.unknown().optional() }).nullable().optional()]);
export const JobStopRequest = z.tuple([z.string(), z.string()]);
export const JobRetryRequest = z.tuple([z.string(), z.string()]);
export const JobStateRequest = z.tuple([z.string(), JobFrame]);
export const JobChangedPayload = z.tuple([z.string(), JobFrame]);
```

Response schemas are loose; agent ack is passed through, never wrapped in `{ok:true,data}`:

```js
export const JobListSuccess = z.looseObject({ ok: z.literal(true), jobs: z.array(JobFrame) });
export const JobStopSuccess = z.looseObject({ ok: z.literal(true), state: z.string().optional(), job: JobFrame.optional(), interrupted: z.boolean().optional() });
export const JobRetrySuccess = z.looseObject({ ok: z.literal(true), jobId: z.string().min(1), state: z.string().optional(), job: JobFrame.optional() });
```

### Job service and runtime

`src/service/job.js` exposes `listJobs`, `stopJob`, `retryJob`, and `publishState`.

`src/logic/job/runtime.js` binds `{ io, connections, knownAgent, agentNameOfSocket, requestTimeoutMs }` once (same-object idempotent; different object throws). It is bound by `panel_job_server` for direct tests and by `mindserver` in production.

`src/logic/job/local.js` returns semantic kinds, not wire acks:

```js
{ kind: 'ack', ack }
{ kind: 'unknown_agent' }
{ kind: 'agent_offline' }
{ kind: 'timeout', event, timeoutMs }
{ kind: 'bad_ack', event }
{ kind: 'emit_error', event, detail }
{ kind: 'frame', agentName, frame }
{ kind: 'dropped' }
```

It resolves the target from the injected runtime, calls `logic/job/forward.js`, and never stores a server-side job list. `publishState` uses `logic/job/wire.js` for the whitelist projection.

The forwarder must emit exactly once, time out after 5 seconds by default, reject non-object replies as `bad_ack`, and map `emit()` exceptions to `emit_error`. A late callback after timeout must not settle twice.

### Panel job controller and adapter

`src/controller/panel_job_controller.js` exports handlers, not a second event registrar:

```js
export async function handleJobList(socket, rawArgs, ack, context) {}
export async function handleJobStop(socket, rawArgs, ack, context) {}
export async function handleJobRetry(socket, rawArgs, ack, context) {}
export function handleJobState(socket, agentName, view, context) {}
```

The controller owns protocol policy and mapping: PANEL_ONLY, rate limits, positional normalization, `str(jobId, 64)`, service error-to-`CONTROL_CODE` mapping, and the `job:state` identity gate. It calls the service and never reads `agent_connections`, emits to an agent socket, or stores job state.

`panel_job_server.js` remains the event-registration adapter and keeps the literal `socket.on('job:list'...)`, `job:stop`, `job:retry`, and `job:state` anchors so `compat-lock.mjs` keeps the same extraction scope. It keeps `splitAck`, calls controller handlers, and replies once. It must contain no target lookup, timeout, role check, or frame projection.

```js
import { handleJobList, handleJobRetry, handleJobState, handleJobStop } from '../../controller/panel_job_controller.js';
import { jobWireFrame } from '../../logic/job/wire.js';
export { jobWireFrame };
```

For direct tests, `panel_job_server` binds the job runtime and registers `job/local` only if no implementation is registered; it never overwrites a production spy/local implementation. The production `mindserver` binds the runtime with `connections`, `knownAgentName`, `agentNameOfSocket`, and `io` and passes `agentNameOfSocket` into the adapter dependency set.

### Agent control service

`src/service/agent_control.js`:

```js
export const AGENT_CONTROL_METHODS = Object.freeze(['start', 'stop', 'restart', 'destroy']);
export const agentControl = defineService('agent-control', AGENT_CONTROL_METHODS);
```

`src/logic/agent_control/local.js` uses injected dependencies:

```js
createLocalAgentControlImpl({
  supervisor,          // mindcraft parameter in createMindServer
  connections,         // agent_connections object
  knownAgent,          // knownAgentName
  forgetAgentConn,     // clear output buffer / connection remnants
  statusUpdate,        // agentsStatusUpdate
})
```

Return contracts:

```js
start({ name }) -> Promise<{ ok:true, started:true, changed:true } | { ok:false, code:'UNKNOWN_AGENT'|'ALREADY_RUNNING', reason:string, exited:boolean }>
stop({ name }) -> { ok:true, changed:true }
restart({ name }) -> { ok:true } | { ok:false, code:'NOT_RUNNING' }
destroy({ name }) -> Promise<{ ok:true, destroyed:true, reason:string, escalated:boolean } | { ok:false, code:'NOT_RUNNING', reason:string }>
```

The logic must preserve: `startAgent` result `started:false` is not success; `destroyAgent` must await confirmation; only a confirmed destroy may call `forgetAgentConn`; `restart-agent` is sent to the target's live socket; status update happens after the actual action outcome, not before.

## Task W2A.1: Move the pure panel job protocol

**Files:**
- Create: `mindcraft/src/model/entity/panel_job.js`
- Modify: `mindcraft/src/agent/library/panel_job_protocol.js`
- Test: `mindcraft/tools/job_protocol_entity_unit.mjs`
- Existing regression: `mindcraft/tools/panel_job_unit.mjs`

- [x] **Step 1: Write the compatibility/failure test**

Create `tools/job_protocol_entity_unit.mjs` with assertions:

```js
import assert from 'node:assert/strict';
import * as entity from '../src/model/entity/panel_job.js';
import * as legacy from '../src/agent/library/panel_job_protocol.js';

assert.deepEqual(Object.values(entity.JOB_STATE), ['accepted', 'running', 'succeeded', 'failed', 'cancelled']);
assert.deepEqual(entity.TERMINAL_STATES, ['succeeded', 'failed', 'cancelled']);
assert.match(entity.newJobId(1700000000000), entity.JOB_ID_RE);
assert.deepEqual(legacy.classifyPanelMessage('!collectBlocks("木头",4)'), entity.classifyPanelMessage('!collectBlocks("木头",4)'));
assert.match(legacy.newJobId(1700000000000), entity.JOB_ID_RE);
```

- [x] **Step 2: Run the test before moving**

Run: `node tools/job_protocol_entity_unit.mjs`
Expected: FAIL because `src/model/entity/panel_job.js` does not exist.

- [x] **Step 3: Move the pure code and preserve the old path**

Move the pure constants/functions from `src/agent/library/panel_job_protocol.js` into `src/model/entity/panel_job.js`; replace the old file body with `export * from '../../model/entity/panel_job.js';`. Keep `panel_jobs.js` imports and all existing tests unchanged.

- [x] **Step 4: Run compatibility tests**

Run:

```powershell
node tools/job_protocol_entity_unit.mjs
node tools/panel_job_unit.mjs
```

Expected: both PASS.

- [x] **Step 5: Commit**

```powershell
git -C mindcraft add src/model/entity/panel_job.js src/agent/library/panel_job_protocol.js tools/job_protocol_entity_unit.mjs
git -C mindcraft commit -m "refactor(job): move pure panel job protocol to model"
```

## Task W2A.2: Add job contracts and generated types

**Files:**
- Create: `mindcraft/src/api/jobs.js`
- Modify: `mindcraft/src/api/index.js`
- Test: `mindcraft/tools/job_contract_unit.mjs`
- Generated: `web/src/api/types.gen.ts` via `node tools/gen_api_types.mjs`

- [x] **Step 1: Write the contract test**

Cover `JobFrame` accepts a real `panelJobs` snapshot; tuple requests accept the real positional shapes; a missing `id` is rejected with a field path; `state` remains optional during the parity phase; failure responses keep `code/message/reason` optional; all four `job:*` events are registered; `job:changed` has an outbound tuple contract.

- [x] **Step 2: Run and observe failure**

Run: `node tools/job_contract_unit.mjs`
Expected: FAIL because `api/jobs.js` is missing.

- [x] **Step 3: Add exact schemas**

Implement the interfaces in the “Job API” section. Add:

```js
['job:list', { schema: jobsApi.JobListRequest, response: jobsApi.JobListResponse, direction: 'in', ... }]
['job:stop', { schema: jobsApi.JobStopRequest, response: jobsApi.JobStopResponse, direction: 'in', ... }]
['job:retry', { schema: jobsApi.JobRetryRequest, response: jobsApi.JobRetryResponse, direction: 'in', ... }]
['job:state', { schema: jobsApi.JobStateRequest, direction: 'in', ... }]
['job:changed', { schema: jobsApi.JobChangedPayload, direction: 'out', ... }]
```

Add the generated names to `SCHEMAS`. Require `JobFrame.id`; keep `state` optional until the separate hardening pass so `jobWireFrame()` parity is preserved.

- [x] **Step 4: Regenerate and verify types**

Run:

```powershell
node tools/gen_api_types.mjs
node tools/gen_api_types.mjs --check
node tools/job_contract_unit.mjs
npm --prefix ../web run typecheck
```

Expected: all pass and `web/src/api/types.gen.ts` contains the new job types.

- [x] **Step 5: Commit**

```powershell
git -C mindcraft add src/api/jobs.js src/api/index.js tools/job_contract_unit.mjs
git -C mindcraft commit -m "feat(job): define panel job contracts"
```

## Task W2A.3: Extract frame whitelist and local job forwarding

**Files:**
- Create: `mindcraft/src/logic/job/runtime.js`
- Create: `mindcraft/src/logic/job/forward.js`
- Create: `mindcraft/src/logic/job/wire.js`
- Create: `mindcraft/src/logic/job/local.js`
- Create: `mindcraft/src/logic/job/remote.js`
- Modify: `mindcraft/src/logic/assemble.js`
- Modify: `mindcraft/src/service/job.js`
- Modify: `mindcraft/tools/deploy_mode_unit.mjs`
- Test: `mindcraft/tools/job_service_unit.mjs`

- [x] **Step 1: Write the service tests**

Use fake `target.socket` objects and assertions for:

- `list` sends `job:list` with `{ limit }` and resolves the agent ack unchanged.
- `stop` sends `job:stop` with `{ jobId }`.
- `retry` sends `job:retry` with `{ jobId }`.
- a non-object ack becomes `{ kind:'bad_ack' }`.
- a missing `emit`/throwing emit becomes `{ kind:'emit_error' }`.
- timeout is deterministic with `requestTimeoutMs: 20` and resolves `{ kind:'timeout' }`.
- `wireFrame` keeps only the old `WIRE_FIELDS`, rejects no-id frames, and drops unknown fields.
- remote implementation throws `NotImplementedError` with the existing missing-protocol style.

- [x] **Step 2: Run the test before implementation**

Run: `node tools/job_service_unit.mjs`
Expected: FAIL because `src/logic/job/local.js` is missing.

- [x] **Step 3: Implement the frame, facade, and forwarder**

Move `WIRE_FIELDS`/`jobWireFrame` into `logic/job/wire.js`; implement `logic/job/runtime.js` and `logic/job/forward.js`; implement `createLocalJobImpl()` in `logic/job/local.js`; create `service/job.js` with `listJobs/stopJob/retryJob/publishState`; add the remote stub and register the service in `logic/assemble.js`. Update `deploy_mode_unit.mjs` only for the new registry entry and explicit remote-not-implemented behavior.

- [x] **Step 4: Run service and deployment tests**

Run:

```powershell
node tools/job_service_unit.mjs
node tools/deploy_mode_unit.mjs
```

Expected: both PASS; local implementation appears in the registry and remote throws explicitly.

- [x] **Step 5: Commit**

```powershell
git -C mindcraft add src/logic/job src/service/job.js src/logic/assemble.js tools/job_service_unit.mjs
git -C mindcraft commit -m "refactor(job): add stateless local job service"
```

## Task W2A.4: Add panel job controller and thin the adapter

**Files:**
- Create: `mindcraft/src/controller/panel_job_controller.js`
- Modify: `mindcraft/src/agent/library/panel_job_server.js`
- Modify: `mindcraft/src/mindcraft/mindserver.js` only if the attach dependency list changes
- Test: `mindcraft/tools/panel_job_controller_unit.mjs`
- Existing test: `mindcraft/tools/panel_job_unit.mjs`

- [x] **Step 1: Write the controller matrix**

Add tests for:

- panel connection can call `job:list/stop/retry`; agent/unknown role gets `PANEL_ONLY`.
- rate limit returns `RATE_LIMITED` and does not call service.
- unknown agent returns `UNKNOWN_AGENT`; known offline agent returns `NOT_IN_GAME`.
- exact job id validation returns `BAD_REQUEST` for empty/too-long ids.
- service `timeout` maps to `BAD_REQUEST`; service `emit_error` maps to `NOT_IN_GAME`; service agent ack is passed through unchanged.
- `job:state` from panel is ignored; from an agent with known name calls `wireFrame` and returns exactly one frame for the adapter to emit as `job:changed(name, frame)`.
- invalid `job:state` frame is ignored without crashing.

- [x] **Step 2: Run and observe failure**

Run: `node tools/panel_job_controller_unit.mjs`
Expected: FAIL because `handleJobList/handleJobStop/handleJobRetry/handleJobState` are missing.

- [x] **Step 3: Move policy, not the state machine**

Implement the handler functions and make `panel_job_server.js` call them while retaining the literal `socket.on('job:*')` anchors. Keep `attachPanelJobServer` public and keep `jobWireFrame` re-export. Do not move `panel_jobs.js` or agent-side command execution.

- [x] **Step 4: Run all job regressions**

Run:

```powershell
node tools/panel_job_unit.mjs
node tools/panel_job_controller_unit.mjs
node tools/job_contract_unit.mjs
```

Expected: all PASS; existing `panel_job_unit` assertions for panel-only, timeout, whitelist and agent-only status remain green.

- [x] **Step 5: Commit**

```powershell
git -C mindcraft add src/controller/panel_job_controller.js src/agent/library/panel_job_server.js src/mindcraft/mindserver.js tools/panel_job_controller_unit.mjs
git -C mindcraft commit -m "refactor(job): route panel job events through controller"
```

## Task W2A.5: Bind job:state to the server-resolved agent identity

**Files:**
- Modify: `mindcraft/src/controller/panel_job_controller.js`
- Modify: `mindcraft/src/agent/library/panel_job_server.js`
- Modify: `mindcraft/src/mindcraft/mindserver.js`
- Test: `mindcraft/tools/panel_job_controller_unit.mjs`

- [x] **Step 1: Write the spoofing regression**

Add tests proving that an agent socket bound to `alpha` cannot push `job:state('beta', frame)`; panel sockets, unbound agent sockets, and unknown agent names are dropped; `alpha -> alpha` still broadcasts exactly once.

- [x] **Step 2: Pass the bound identity from the adapter**

Pass `agentNameOfSocket(socket)` into the controller context. In `handleJobState`, require `boundAgentName` to exist and equal the payload agent name before calling `job.publishState`. Keep the current no-ack/drop behavior.

- [x] **Step 3: Run the focused tests**

Run:

```powershell
node tools/panel_job_unit.mjs
node tools/panel_job_controller_unit.mjs
node tools/control_plane_r6_unit.mjs
```

Expected: all PASS; the mismatch case must not call `io.emit`.

- [x] **Step 4: Commit as a separate security-tightening commit**

```powershell
git -C mindcraft add src/controller/panel_job_controller.js src/agent/library/panel_job_server.js src/mindcraft/mindserver.js tools/panel_job_controller_unit.mjs
git -C mindcraft commit -m "fix(job): bind job state to server-resolved agent"
```

This is intentionally separate from the pure migration commits; do not hide the behavior change inside the controller rewrite.

## Task W2B.1: Add agent control service and local lifecycle logic

**Files:**
- Create: `mindcraft/src/service/agent_control.js`
- Create: `mindcraft/src/logic/agent_control/local.js`
- Create: `mindcraft/src/logic/agent_control/remote.js`
- Test: `mindcraft/tools/agent_control_service_unit.mjs`

- [x] **Step 1: Write the service test**

Use a fake supervisor and connection registry. Assert:

- `start` calls `supervisor.startAgent(name)` exactly once and returns success when `started` is not false.
- `started:false, reason:'not-found'` maps to `UNKNOWN_AGENT`.
- `started:false, exited:false` maps to `ALREADY_RUNNING` and preserves `exited:false`.
- `stop` calls `supervisor.stopAgent(name)` and reports a status update.
- `restart` with no live socket returns `NOT_RUNNING` and does not call supervisor.
- `restart` with a live socket emits `restart-agent` once.
- `destroy` with `ok:false` does not call `forgetAgentConn`.
- confirmed `destroy` calls `forgetAgentConn` once and preserves `reason/escalated`.

- [x] **Step 2: Run and observe failure**

Run: `node tools/agent_control_service_unit.mjs`
Expected: FAIL because the service is missing.

- [x] **Step 3: Implement the stateless wrapper**

Implement the interfaces in the “Agent control service” section. Keep all process-kill and output-buffer semantics in the injected supervisor/helpers; do not import `mindserver.js` from logic.

- [x] **Step 4: Run service tests**

Run: `node tools/agent_control_service_unit.mjs`
Expected: PASS.

- [x] **Step 5: Commit**

```powershell
git -C mindcraft add src/service/agent_control.js src/logic/agent_control tools/agent_control_service_unit.mjs
git -C mindcraft commit -m "refactor(agent): add lifecycle control service"
```

## Task W2B.2: Rewire agents controller and composition root

**Files:**
- Modify: `mindcraft/src/controller/agents_controller.js`
- Modify: `mindcraft/src/mindcraft/mindserver.js`
- Test: `mindcraft/tools/control_plane_guard_unit.mjs`
- Test: `mindcraft/tools/control_plane_r6_unit.mjs`
- Test: `mindcraft/tools/api_contract_demo.mjs`

- [x] **Step 1: Add controller/service spy assertions**

Before rewiring, add or update tests that prove the four handlers call `agentControl` methods, while rate/role/knownAgent/idempotency remain before the service. Assert:

- non-panel rejected before service;
- `requestId` replay does not call service twice;
- `start` failure emits `start-agent-failed`;
- `destroy` failure emits `destroy-agent-failed` and does not call `forgetAgentConn`;
- success results preserve ack shapes.

- [x] **Step 2: Register agentControl at the composition root**

In `createMindServer`, after `mindcraft`, `agent_connections`, `knownAgentName`, `forgetAgentConn` and `agentsStatusUpdate` are available, register:

```js
const agentControlImpl = createLocalAgentControlImpl({
    supervisor: mindcraft,
    connections: agent_connections,
    knownAgent: knownAgentName,
    forgetAgentConn,
    statusUpdate: agentsStatusUpdate,
});
registerService(agentControl, agentControlImpl, { implName: 'agent-control/local' });
```

Import `registerService`, `isRegistered`, `agentControl`, and `createLocalAgentControlImpl` at the composition root. Guard against duplicate registration only if the existing process can create the server more than once; do not silently replace an existing implementation.

- [x] **Step 3: Replace only the four inline actions**

In `agents_controller.js`, keep the current `idempotentHandler(socket, event, ...)`, `takeToken`, `requirePanel`, `knownAgent`, ack wrapper and event-specific notification strings. Replace `mindcraft.startAgent/stopAgent/destroyAgent` calls with `agentControl.start/stop/restart/destroy` and map the service result to the existing `CONTROL_CODE` values.

- [x] **Step 4: Update source-location guards**

Update `control_plane_guard_unit.mjs` and `control_plane_r6_unit.mjs` so they assert the new location rather than weakening the rule:

- controller still has the rate limit and `knownAgent` checks;
- controller calls `agentControl.start/destroy`;
- service has `await supervisor.startAgent` and `await supervisor.destroyAgent`;
- no direct `mindcraft.startAgent` remains in `agents_controller.js`.

Also update `api_contract_demo.mjs` if its expected control response/event list changes.

- [x] **Step 5: Run control-plane regressions**

Run:

```powershell
node tools/agent_control_service_unit.mjs
node tools/control_plane_guard_unit.mjs
node tools/control_plane_r6_unit.mjs
node tools/mindserver_gate_unit.mjs
node tools/api_contract_demo.mjs
```

Expected: all PASS.

- [x] **Step 6: Commit**

```powershell
git -C mindcraft add src/controller/agents_controller.js src/mindcraft/mindserver.js tools/control_plane_guard_unit.mjs tools/control_plane_r6_unit.mjs tools/api_contract_demo.mjs
git -C mindcraft commit -m "refactor(agent): route lifecycle controls through service"
```

## Task W2C: Contract cleanup, artifacts, and final gate

**Files:**
- Modify: `docs/arch/p0-contract.md`
- Modify: `docs/superpowers/plans/2026-11-30-architecture-migration.md`
- Generated: `mindcraft/web-dist/**`
- Modify: `compat.lock.json`

- [x] **Step 1: Update architecture facts**

Record that `panel_job_server.js` is now a thin attach wrapper, `job:*` contracts are registered, `agent_control` is registered in the composition root, and `create-agent/stop-all-agents` remain outside this wave.

- [x] **Step 2: Run the W2A/W2B focused suite**

```powershell
node tools/unit_all.mjs panel_job
node tools/unit_all.mjs control
node tools/unit_all.mjs job
```

Expected: all PASS.

- [x] **Step 3: Rebuild artifacts and lock the two repositories**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release.ps1 -SkipDocker
```

Commit the child `web-dist` changes, then from the parent repository run:

```powershell
node scripts/compat-lock.mjs --stamp
```

Commit `compat.lock.json` only after the child web-dist commit is clean.

- [x] **Step 4: Run the full gates**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-all.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release.ps1 -VerifyOnly
node scripts/compat-lock.mjs --verify
```

Expected: all PASS. If `test-all` exposes fixture isolation failures after the runtime binding changes, fix the fixture’s `unbindBoardHandle`/service reset rather than weakening the binding guard.

- [x] **Step 5: Update the parent migration plan**

Mark only W2A/W2B tasks complete. Do not mark W3-W8 complete. Commit:

```powershell
git add docs/arch/p0-contract.md docs/superpowers/plans/2026-11-30-architecture-migration.md
git commit -m "docs(plan): mark W2 job control plane complete"
```

## Test Matrix

| Area | Test | Required assertion |
|---|---|---|
| Pure protocol | `job_protocol_entity_unit.mjs` | model/legacy exports are identical; state/id/classification unchanged |
| API contract | `job_contract_unit.mjs` | tuple requests, frame required fields, five event registrations, generated types match |
| Job service | `job_service_unit.mjs` | exact event/payload forwarding, timeout, non-object ack, wire whitelist |
| Panel controller | `panel_job_controller_unit.mjs` | panel-only, rate limits, service error mapping, `job:state` identity/broadcast |
| Existing panel job | `panel_job_unit.mjs` | all existing state machine, timeout, whitelist and spy behavior remains green |
| Agent control | `agent_control_service_unit.mjs` | start/stop/restart/destroy return and side-effect matrix |
| Control guards | `control_plane_guard_unit.mjs`, `control_plane_r6_unit.mjs` | rate/role/knownAgent/idempotency checks still exist at the new location |
| Contract demo | `api_contract_demo.mjs` | start/stop/restart/destroy request/response registration remains valid |
| Deployment | `deploy_mode_unit.mjs` | job local/remote registration and explicit remote failure |
| Final | `scripts/test-all.ps1` | no cross-repo regression |

## Exit Criteria

- `job:list/job:stop/job:retry/job:state/job:changed` have API schemas and generated types.
- `job:state` rejects an agent that claims another bot's server-resolved identity.
- `panel_job_server.js` contains no panel role, budget, target lookup, timeout, or wire-frame policy; it keeps only event registration, positional/ack adaptation, and dispatch to controller handlers.
- A spy service proves `job:*` handlers call `service.job`, not old inline forwarding.
- `agent_control` service is registered in `createMindServer`; four lifecycle handlers call it.
- `idempotentHandler`, PANEL_ONLY, rate limits, knownAgent, destroy confirmation and failure notifications remain intact.
- `test-all.ps1`, `release.ps1 -VerifyOnly`, and `compat-lock.mjs --verify` all pass.
- W2A and W2B are separate commits with independent rollback points.

## Not in This Wave

- Moving the agent-side `panel_jobs.js` state machine or `mindserver_proxy.js` instruction runner; both remain the execution truth in the agent process.
- `create-agent` settings validation and spawn orchestration.
- `stop-all-agents`.
- Server-side job persistence.
- Any identity/config/federation/terrain/skills migration.
- Remote implementation of panel jobs or agent lifecycle beyond explicit `NotImplementedError` behavior.

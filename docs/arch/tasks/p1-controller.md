# P1 任务书：controller 拆分（move-only）

> 执行者：controller-owner ｜ 前置：`docs/arch/00-分层设计.md` 必读；契约层已就绪

## 目标

把 `mindcraft/src/mindcraft/mindserver.js`（3843 行 / 40 个 socket handler / 9 个 HTTP 路由）按域拆成 `src/controller/` 下的多个模块。

**硬要求：move-only。** 本阶段**只搬不改**——不修 bug、不改逻辑、不顺手优化、不调整日志文案。任何"发现这里可以更好"一律记进台账留给后续，不要在本单做。

## 为什么必须 move-only

那 40 个 handler 带着限流、幂等表、连接表、状态广播时序假设（`STATE_BROADCAST_HEARTBEAT_MS`、`stateFingerprintOf`、`IDEMPOTENT_ACKS` 等）。**同时改结构与逻辑 = 在飞行中换引擎。**

## 域划分（建议，按依赖与你判断可调）

| controller | 负责事件（示例） | 备注 |
|---|---|---|
| `agents.js` | `start-agent` / `stop-agent` / `restart-agent` / `destroy-agent` / `create-agent` / `state-update` / `listen-to-agents` | 与 `idempotentHandler` 强相关，幂等包装保持在调用点 |
| `terrain.js` | `get-terrain` / `get-terrain-stats` 等 | PERF-01 刚改过，注意 surfGrid 上限常量 |
| `board.js` | 任务板相关 socket 与 `attachBoardServer` 接线 | 与 `board_store`/`board_server` 的调用边界 |
| `vault.js` | 保管库相关 | |
| `federation.js` | 联邦相关 | |
| `system.js` | 诊断/健康/静态资源/其余杂项 | 最后搬，作为兜底 |

## 每拆一个域的验收（缺一不可）

1. `cd mindcraft && node tools/unit_all.mjs` ⇒ **165/165，5 跳过**（任何红都停下）。
2. 根仓 `node scripts/tests/ops-regression.mjs` ⇒ **ALL PASS**。
3. **行为等价证据**：拆前把该域事件的「处理函数源码」做一次指纹（如 `sed -n` 抽取 + sha256），拆后把搬走后的函数体做同样指纹，证明**函数体逐字未变**（只换了文件与 import 路径）。
4. 一次只提交一个域（本单不 commit，但要能说清"哪几个文件对应哪一个域"）。

## 保留原样的东西

- `socket.on('<event>', …)` 的**字面锚点**：`control_plane_guard_unit` / `control_plane_r6_unit` 是按锚点抽查 handler 体内安全断言的（限流、knownAgent 收口、await destroyAgent）。改为 `registerXxx(...)` 会让抽查点失效。要么保持 `socket.on` 原样，要么同步改测试并说明。
- 限流 / 幂等 / 连接表 / 广播 / ACL 收紧等横切逻辑的位置与调用顺序。

## 产出

- `src/controller/*.js`（按域）+ 各文件头部注释写明「本文件只做协议适配，业务在 service」
- `mindserver.js` 只剩：HTTP server 装配、socket.io 装配、启动顺序、各 controller 注册调用
- 台账：`docs/audit-r11/fix-probe-rest.md` 追加「P1 controller 拆分」小节，含逐域指纹对比、测试结果行、以及**没搬的部分与原因**

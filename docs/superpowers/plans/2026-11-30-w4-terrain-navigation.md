# W4 Terrain and Navigation Implementation Plan

**Goal:** 把 `request-terrain/get-terrain` 的地形数据边界和导航纯逻辑逐步迁入六层，保持扫描、缓存、失败记忆、路径和真机行为等价。

## Status (2026-11-30)

- [x] **W4a: terrain relay service**
  - `request-terrain` 已走 `relay controller → service/terrain → logic/terrain/runtime → agent get-terrain`
  - 保留 30s timeout、`agent_not_in_game`、`terrain timeout`、ack 原样透传和开发期 response 校验
  - runtime 在 shutdown 解绑
- [x] **W4b: agent terrain view**
  - `mindserver_proxy` 只保留 socket 参数、base64 和 ack
  - `logic/terrain/agent.js` 负责 radius/lod 夹取、bbox、`surfGrid`、`readFailsInBox` 和响应字段
- [x] **W4c: failure-memory key fix**
  - `plan3D` 按全局 `x,y,z` 字符串查 `readFails`，失败记忆开始真实影响代价
  - 新增 `path3d_failmem_unit.mjs`，不再依赖真实地图
- [x] **W4d: terrain DAO / scan / read / fail**
  - 新建 `src/dao/terrain.js` 收口 schema、连接缓存、SQL、事务原语
  - `logic/terrain/{scan,read,fail}.js` 承接扫描事务、只读查询、fail TTL/缓存
  - `terrain3d.js` 保留兼容 re-export
- [x] **W4e: navigation pure core**
  - 迁出 cost、heap、key codec、heuristic、reconstruct、budget、describe
  - 新增 `buildPlanningSnapshot()` + `planVoxel()`；`plan3D()` 只做 DAO 快照 + 纯规划 adapter
  - 固定路径/动作/代价/节点/失败码指纹
- [x] **W4f: executor strategy**
  - 只抽脚位/面位换算、到达判断、规划错误映射、停滞判断
  - `walkTo/execStep` 和所有 bot 动作继续留在 agent 层
- [ ] **W4g: live gate**
  - [x] 真实地形库 `test_nav_opt` / `test_path3d`
  - [x] W4 离线门禁与导航指纹
  - [ ] 真机 `request-terrain` base64 解码
  - [ ] 真机 S2/S3（会通过 RCON clear/give/fill 改写真实世界，需所有者明确授权）
  - [ ] 单 bot 行走、深水、隧道、爬升、超时/中断

## Non-negotiable invariants

- `scanSphere` 单事务；失败必须 ROLLBACK 且不拿旧地图继续规划。
- `loaded===0` 不删旧列；部分观测只替换已观测区间。
- `columnSurfacesCached` / fail cache 的所有写路径必须精确失效。
- `surfGrid` bbox 用全量行计算，LOD 自动抬升与 3000 fail limit 不变。
- `from/to` 在 planner 中是面位 y，`execStep` 才转脚位 `surfaceY + 1`。
- 不新增 terrain/navigation HTTP 命令；W4 只收口数据边界与纯逻辑。

## Gate

```powershell
node tools/terrain_service_unit.mjs
node tools/terrain_controller_unit.mjs
node tools/terrain_agent_unit.mjs
node tools/path3d_failmem_unit.mjs
node tools/terrain3d_unit.mjs
node tools/terrain_scan_fail_unit.mjs
node tools/terrain_scan_preserve_unit.mjs
node tools/map_isolation_unit.mjs
node tools/test_terrain3d.mjs
node tools/nav_core_unit.mjs
node tools/nav_lock_unit.mjs
node tools/path3d_tunnel_unit.mjs
node tools/exec_landing_unit.mjs
node tools/bot005_vertical_unit.mjs
npm run gate
```
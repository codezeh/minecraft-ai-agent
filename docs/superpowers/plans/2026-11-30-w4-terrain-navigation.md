# W4 Terrain and Navigation Implementation Plan

**Goal:** 把 `request-terrain/get-terrain` 的地形数据边界和导航纯逻辑逐步迁入六层，保持扫描、缓存、失败记忆、路径和真机行为等价。

## Status (2026-12-01)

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
  - `logic/terrain/lifecycle.js` 统一关库并清理列/失败点缓存；兼容 `closeDb3d()` 不再命中旧数据
  - `terrain3d.js` 保留兼容 re-export
- [x] **W4e: navigation pure core**
  - 迁出 cost、heap、key codec、heuristic、reconstruct、budget、describe
  - 新增 `buildPlanningSnapshot()` + `planVoxel()`；`plan3D()` 只做 DAO 快照 + 纯规划 adapter
  - 固定路径/动作/代价/节点/失败码指纹
- [x] **W4f: executor strategy**
  - 只抽脚位/面位换算、到达判断、规划错误映射、停滞判断
  - `walkTo/execStep` 和所有 bot 动作继续留在 agent 层
- [ ] **W4g: live gate**
  - [x] 隔离服 `request-terrain` 真实面板闭环：`e2e_first_contact_live` 在 `!survey(32)` 后解码 base64，firstnight **55/55**，`count=3205 / dtype=int16 / pos=types=3205`
  - [x] 隔离服隧道 + 梯子攀爬：`w4g` 场景 **5/5**，隧道前进 1.08 格、梯子 ΔY=4.06
  - [x] 隔离服深水横渡：10/10 通过，10/10 有 `swim-step`，无 pillar/clear-feet
  - [x] 主世界 S3 受控 3×3 平台：曾通过 9/9（RCON 造场、实测 9 格）
  - [ ] 主世界 S2 砍 8 橡木：**未通过**。2026-12-01 带 64 dirt 垫脚复跑仍只拿到 **7/8**，516s `TIMEOUT`；更早样本为 6/8、5/8、3/8
  - [ ] W4g 整体仍不能标记完成：真实水岸仍出现 `swim(...) TIMEOUT` / `NO_TARGET`，需继续修导航或明确接受该真实地形失败
## Live gate evidence (2026-12-01)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e.ps1 -Scenario firstnight
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e.ps1 -Scenario w4g
node tools/test_real_terrain.mjs
```

- 隔离服 firstnight：**55/55**；面板 `request-terrain` 解码 `count=3205`，base64 长度与 dtype 对齐
- 隔离服 w4g：**27/27**；隧道、梯子、深水 10/10
- 主世界 S2：**未通过**，带 64 dirt 复跑 **7/8 / 516s / TIMEOUT**；现场仍有 `swim(...) TIMEOUT`、`NO_TARGET`
- 主世界 S3：受控 3×3 场地曾 **9/9**；本轮 S3 受远处造场影响出现 OUT_OF_REACH，不能把它当成稳定通过
- 主世界测试前冷备：`data/backups/w4g-pre/world-20261201-131020`，`verify-world-backup.ps1` **138/138**
- 测试后主世界已从该冷备恢复；测试服/主服均无残留 java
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
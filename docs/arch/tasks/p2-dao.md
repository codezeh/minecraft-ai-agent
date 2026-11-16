# P2 任务书：dao 收口（先 board 域）

> 执行者：dao-owner ｜ 前置：`docs/arch/00-分层设计.md` 必读

## 目标

把散落的 SQL 收进 `src/dao/`，按表一文件，返回 `model/entity` 的对象。

现状：SQL 散在 **12 个文件**，横跨三层——
`agent/library/`（board_store 99 处、terrain3d 28、secrets_vault、board_inventory、board_server）、
`mindcraft/`（config_center、federation、global_store、local_only、offline_identity_risk）、
`agent/`（coder、permissions）。

## 本轮只做 board 域

`board_store.js`（2933 行 = 99 处 SQL + 222 个业务分支）是最集中的一处，也是**双形态**（局域网 SQLite / 远程共享板）最先要换实现的地方。先做它，其余域登记为「待迁入」，不要一次铺开。

## 做法：加壳 + 逐步搬，不做大爆炸重写

1. 先建 `src/dao/board.js`：把 board 相关的**读**语句迁进去（纯查询最容易验证）。
2. `board_store.js` 内部改为调用 `dao/board.js`，保留原有函数签名 ⇒ 所有既有调用方零改动。
3. 写语句同样处理，但**事务边界必须留在原处**——dao 只做单条语句/单事务封装，不接管跨表业务事务。
4. 一次搬一类语句（read / write / schema），每类跑一次验证。

## 必须守住的三条

- **SQL 语义零变化**：迁移只允许改变"语句写在哪"，不允许改 SQL 文本、索引提示、事务边界、`PRAGMA` 设置。
- **性能不得退化**：`board_store` 有热路径（认领/租约/心跳）。迁移前后用同一夹具各跑一次，记录耗时；退化即回退。参考：上一轮 `PERF-04` 的列查询缓存、`PERF-09` 脏集合都有专门实现，别搬丢。
- **不碰 `terrain3d.js`**：它归属地形模块，且刚经历 PERF-01/02 改造，本单不介入。

## 验收

1. `cd mindcraft && node tools/unit_all.mjs` ⇒ **165/165**。其中 board 相关用例（`board001_claim_scan` 14、`board002_claim_items` 17、`board003_attempt_lease` 30、`board_b3` 23）必须全绿。
2. **行为等价**：迁移前后对同一夹具的 board 状态做指纹（表行 + 版本号 + 租约字段），逐字相同。
3. 性能对比表：认领扫描 / 认领物品 / 租约续期三条热路径的耗时（迁移前 vs 后）。
4. `npx eslint` 干净；`lint_hard` 不退化。

## 产出

- `src/dao/board.js` + `src/model/entity/board*.js`（如需要）
- 台账：`docs/audit-r11/fix-probe-rest.md` 追加「P2 dao 收口（board 域）」小节，含迁移清单（哪条 SQL 从哪个文件搬到哪）、指纹对比、性能表、以及**未迁移的部分与原因**（例如"跨表事务留在 board_store"）

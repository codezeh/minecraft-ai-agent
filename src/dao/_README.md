# `dao/` — SQL 唯一出口

## 这一层是什么

**只有这里能出现 SQL**。对上层暴露"数据动作"（`findJobs` / `countJobsByState`），
而不是暴露 SQL 字符串或表名。

## 两条硬纪律

1. **只用 prepared statement**：`db.prepare('… WHERE state = ?').all(state)`。
   不拼字符串 —— 拼字符串同时带来注入风险与"值里有引号就炸"的脆弱性。
2. **不做业务判断**。DAO 里出现
   `if (state === 'running' && leaseUntil < Date.now())` 就是走错了：那是 `logic/` 的状态机。
   DAO 只回答"按这些条件取出的行是什么"。

## 不该放什么（看到这些就是走错了）

| 走错的样子 | 正确去处 | 为什么 |
| --- | --- | --- |
| `if (rows.length === 0) throw new Error('没有任务')` | `logic/` | 空集是不是错误，是业务语义 |
| `rows.map(r => ({ ...r, args: JSON.parse(r.args) }))` | `logic/`（或 dto 映射） | 解析失败的兜底策略属于业务 |
| `const db = openBoard()` 全局单例 | 装配点注入 `handle` | 单例会让"测试里连到生产库"成为可能 |
| `import { board } from '../service/board.js'` | 不会发生 | DAO 不知道"谁在问"（lint 拦） |
| `fs.readFileSync(...)`（非数据库文件） | `logic/` | 本层只负责数据库 |
| 在 SQL 里 `COALESCE(state, 'pending')` 补默认值 | `logic/` | SQL 里补默认值 = 业务规则藏在 SQL |

## 只能 import 谁

- ✅ `../model/**`（列名清单 `BOARD_JOB_COLUMNS`、行结构 typedef、错误类型）
- ✅ Node 内置（`node:sqlite` 等，迁移时由装配点传句柄，本层通常不需要）
- ❌ `../api/**`、`../service/**`、`../logic/**`、`../controller/**`、历史目录

## 列名只有一个来源

`board.js` 的 `JOB_COLUMNS` 直接 re-export `model/entity/board_job.js` 的清单，
**不在 DAO 里手打字面量**。这样"表结构改了"只有一个地方要改，SELECT 不会悄悄漏列。

## 现状（P2 dao 收口之后）

`board.js` 是 board 域 SQL 的**唯一出口**：`jobs` / `claims` / `shared` / `team` /
`team_member` / `team_chest` 的读写语句、建表脚本（`BOARD_SCHEMA`）、幂等迁移用的
PRAGMA/DDL，以及事务控制语句（只提供"执行一条 BEGIN/COMMIT/ROLLBACK"，
**事务边界仍在调用方**）。

`board_dao.js` 只剩 **re-export**（P1 骨架期的文件名），实体只在 `board.js` ——
别把它改回成第二份实现。

`src/agent/library/board_store.js` 仍然保留**全部业务判断**（状态机、重试计数、
进度单调、租约语义）与**跨表事务**，只是不再出现 SQL。验证方式：

```bash
cd mindcraft
node tools/board_dao_parity.mjs --sql-trace     # 实际执行的 SQL 集合 + 行为指纹
node tools/board_dao_ab.mjs --before <迁移前的 board_store.js>   # 三条热路径 A/B 耗时
```

★ 迁移纪律：**SQL 文本零变化**。`--sql-trace` 抓的是"实际执行的语句"，迁移前后
逐条相同才算搬对了（清单与结论见 `docs/audit-r11/fix-probe-rest.md`）。

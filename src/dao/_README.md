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

`board_dao.js` 的 `JOB_COLUMNS` 直接 re-export `model/entity/board_job.js` 的清单，
**不在 DAO 里手打字面量**。这样"表结构改了"只有一个地方要改，SELECT 不会悄悄漏列。

## 现状

`board_dao.js` 的 `findJobs` / `countJobsByState` 是**签名 + 执行契约**（占位抛
`NotImplementedError`），消息里写了迁移要点（列名用 `JOB_COLUMNS`、条件用 `?` 绑定、
补 0 属于 logic 不属于 SQL）。

现役 SQL 在 `src/agent/library/board_store.js` —— **迁移前它是唯一真相**，
不要在新层里复制一份 SQL 出来（两份 SQL 必然漂移，本仓有过 `chests.json` 与
`flow_store` 两份账本并存的先例）。

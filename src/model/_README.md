# `model/` — 数据结构层（叶子层，谁都能用它，它不依赖谁）

## 这一层是什么

三类**纯声明**，零依赖、零副作用：

| 子目录/文件 | 放什么 | 与谁对应 |
| --- | --- | --- |
| `entity/` | **数据库行**的形状（列名、类型、可空性） | 与 DDL 逐列对应 |
| `dto/` | **跨层/跨进程**传输的形状（驼峰、已解析的 JSON） | 与 `api/` 契约对应 |
| `errors.js` | 分层/流程错误的类型（`NotImplementedError`、`ServiceNotRegisteredError`…） | 被所有层共用 |

## entity 与 dto 为什么必须分开

- `entity` = **库里长什么样**：列名是历史资产（`lease_until` 这种下划线，改名要迁移）；
- `dto` = **对外长什么样**：驼峰、`args` 已 `JSON.parse`、只暴露该暴露的字段。

不分开的后果是"把数据库行直接返给前端"，然后那套下划线字段名变成事实契约，以后再也拆不开。
现在两份都还只是声明，但**从第一天就分开**。

## 不该放什么（看到这些就是走错了）

| 走错的样子 | 正确去处 | 为什么 |
| --- | --- | --- |
| `export function listJobs() { … }` | `logic/` | model 只放形状，不放行为 |
| `import { board } from '../service/board.js'` | 不可能 | model 被所有层依赖，反向依赖立刻成环（lint 拦） |
| `JSON.parse(row.args)` 在这里做 | `logic/` 或 dto 映射函数（放 logic） | 解析失败的兜底是业务决策 |
| 业务错误（"任务已被领取"） | `api/` 的契约里定义 | 那属于域语义，会随策略变 |
| zod schema 写在这里 | `api/` | 校验规则属于契约层，model 只描述形状 |

## 只能 import 谁

- ✅ **什么都不 import**（除了 JSDoc 里的类型引用）
- ❌ 任何其它层、任何外部库、任何 I/O

这是唯一一条"绝对"的规则：model 是**叶子**。它一旦依赖谁，环就出现了。

## 现状

- `entity/board_job.js`：`jobs` 表的列清单与行 typedef，**事实来源**是
  `src/agent/library/board_store.js` 的 `CREATE TABLE jobs`（文件里写了同步纪律）
- `dto/board_dto.js`、`dto/connection_dto.js`：任务/连接的传输形状
- `errors.js`：四个分层错误类型（`LayerError` 基类 + `NotImplementedError` /
  `ServiceNotRegisteredError` / `ServiceContractError`）

★ 没有 `entity/connection.js` 之类的文件 —— 因为 connection 域**没有数据库表**。
不要为了"目录对称"编造表结构。

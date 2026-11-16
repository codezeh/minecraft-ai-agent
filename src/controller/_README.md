# `controller/` — 协议适配层

## 这一层是什么

**协议与业务的接缝**。socket 事件、HTTP 路由这一层进来，被翻译成"一起业务调用"，再把结果/异常
翻译回协议能表达的东西。**它是可替换的**：将来加 HTTP 通道时，新写一个 controller，
复用同一份 `api/` 契约与同一批 `service/` 方法。

## 固定四步（顺序不要变）

1. **解析**：把协议给的原始形态变整齐（`"host:port"` 拆开、字符串数字转数字）
2. **校验**：调 `api/<域>.js` 的 zod schema（`safeParse`，**不抛**给你自己处理）
3. **调用**：`service.<域>.<方法>(...)` —— 不知道背后是 local 还是 remote
4. **组装**：返回 `{ok:true,data}` 或 `{ok:false,code,detail,issues}`（异常在这里收敛成协议错误码）

## 不该放什么（看到这些就是走错了）

| 走错的样子 | 正确去处 | 为什么 |
| --- | --- | --- |
| `if (job.state === 'running' && Date.now() > job.leaseUntil)` | `logic/` | 这是状态机，不是适配 |
| `import { findJobs } from '../dao/board_dao.js'` | service 加方法 → logic 调 dao | lint 会直接报错；DAO 也会因此多出"谁在问"的知识 |
| `import { assemble } from '../logic/assemble.js'` | 装配发生在启动入口 | controller 若自己装配，同一个进程可能装两套实现 |
| `if (mode === 'remote') { …另一套逻辑… }` | 两套 `logic/<域>/{local,remote}.js` | 形态分支出现在 controller = 双形态失效 |
| `db.prepare(...)` / `fs.readFileSync(存档路径)` | `dao/` / `logic/` | 协议层碰存储，测试与迁移都会被绑死 |
| 校验规则手写一遍（`if (!x) return …`） | `api/` 的 schema | 两个通道各写一份 ⇒ 必然漂移 |

**允许的 if**：解析分支（合串/对象两种入参）、错误映射分支。**不允许**业务分支。

## 只能 import 谁

- ✅ `../api/**`、`../service/**`、`../model/**`
- ✅ 同层同目录（`./board_controller.js`，例如复用 `toErrorResult`）
- ❌ `../dao/**`、`../logic/**`、`../controller/**`（跨子目录）、历史目录

## 现状

`board_controller.js`、`connection_controller.js` 是**形态样板**：已按四步写好，
但**尚未**接到任何真实通道（接线属 `mindserver.js`，本轮不动）。
接线时照这两个文件的形状写，不要另起一套。

`connection_controller.js` 额外负责 `host:port` 合串解析（`parseTarget`）——
这是协议习惯，不是业务规则；IPv6 必须写 `[::1]:25565`，漏方括号会被**明确拒绝**而不是猜。

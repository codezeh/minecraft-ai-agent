# `api/` — 契约层（zod schema + 事件注册表）

## 这一层是什么

**"长什么样"的唯一真相**：请求/响应的形状、取值范围、事件名与其负载。
两个通道（socket / 未来的 HTTP）都要 import 这里 —— 契约只有一份。

## 该放什么

- 各域的 zod schema：`board.js`、`connection.js`、`terrain.js`
- 事件注册表：`events.js`（`defineEvent` / `getEvent` / `parseEventPayload`）
- 契约→JSON Schema 的导出工具：`json_schema.js`（替代 GoFrame 的 `gf gen`，见 ADR-0002）

## 不该放什么（看到这些就是走错了）

| 走错的样子 | 正确去处 | 为什么 |
| --- | --- | --- |
| `await db.prepare('SELECT …')` | `dao/` | 契约层一旦碰库，就无法被前端/协议复用 |
| `if (job.state === 'running') { … 业务 … }` | `logic/<域>/` | 业务策略会变；契约不该随策略变 |
| `import { board } from '../service/board.js'` | controller 里调 service | api 被 service 依赖，反向 import 会成环（lint 会拦） |
| 从 `mindserver.js` 抄一段处理器进来 | `controller/` | 处理器是协议适配，不是契约 |

## 只能 import 谁

- ✅ `../model/**`（DTO/表结构类型、错误类型）
- ✅ 外部的 `zod`
- ❌ `../service/**`、`../logic/**`、`../dao/**`、`../controller/**`（eslint 强制）
- ❌ 历史目录 `../agent/**`、`../mindcraft/**` 等

## 两条纪律

1. **只放形状，不放业务规则**。判据："这条规则换个业务策略就要改吗？"要 → logic。
2. **事件名必须与真实协议逐字一致**。骨架期 `events.js` 里带 `exampleOnly: true` 的条目
   **尚未**与 `mindserver.js` 对齐；接线时逐个 `grep "sock.on('"` 核对，对不上就改这里，
   **不要**在 controller 里悄悄放宽校验（那会让契约变成摆设）。

## 为什么这层现在就要（而不是"以后再说"）

双形态（局域网/远程）要求同一份契约能被两套实现共用。契约若能随实现漂移，
"可替换"就是假的：换实现时前端必然跟着改。所以契约先立、且与实现解耦。

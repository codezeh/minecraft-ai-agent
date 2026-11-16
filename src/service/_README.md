# `service/` — 接口层（门面 + 注册机制）

## 这一层是什么

**"能做什么"的声明**，与"怎么做的"分离。每个域一个文件（`board.js` / `terrain.js` /
`connection.js`），导出一个**门面对象**：方法名固定，实现在装配期注入。

它存在的唯一理由是 **双形态**：局域网联机（local）与远程联机（remote）要能互换，
而调用方（controller/面板）不该知道自己用的是哪套。

## 怎么用

```js
// 调用方（controller）
import { board } from '../service/board.js';
const result = await board.listJobs({ state: 'pending' });
```

```js
// 装配方（logic/assemble.js，启动时一次）
registerService(board, createLocalBoardImpl(deps), { implName: 'board/local' });
```

## 核心机制

- `defineService(name, methods)` → 门面。方法由**清单生成**，不是手写转发（漏写会变成运行期 TypeError）
- `registerService(facade, impl, {implName})` → 注入实现。**装配期检查方法齐全**
  （`ServiceContractError`），把"少实现一个方法"从运行期提前到启动
- **未注册就调用** ⇒ `ServiceNotRegisteredError`，消息里直接写"请去 `logic/assemble.js` 的 `assemble()` 注册"
- **重复注册** ⇒ 抛错，不静默覆盖（两处装配入口抢着注册是缺陷，不是配置）

## 不该放什么（看到这些就是走错了）

| 走错的样子 | 正确去处 | 为什么 |
| --- | --- | --- |
| `import { findJobs } from '../dao/board_dao.js'` | `logic/<域>/` 调用 dao | service 一旦绑 DAO，"换实现"就只能连库一起换（lint 拦） |
| `import { createLocalBoardImpl } from '../logic/board/local.js'` | `logic/assemble.js` | 接口层反向依赖实现 ⇒ 双形态退化成写死 local（lint 拦） |
| `if (q.state === 'running') { … }` | `logic/` | 业务判断不是接口 |
| `throw new Error('随便写')` | `model/errors.js` 的类型 | 调用方要靠 `code` 分流，不能匹配字符串 |
| 在这里 `fs`/`fetch`/`db` 任何 I/O | `logic/` 或 `dao/` | 接口层必须能被"无副作用地 inspect"（面板要显示当前实现） |

## 只能 import 谁

- ✅ `../model/**`、`../api/**`
- ✅ 同层（`./registry.js`、`./board.js`）
- ❌ `../dao/**`、`../logic/**`、`../controller/**`、历史目录

## 方法清单 = 契约（三处必须同步）

改一个域的方法名时，**同时**改：

1. `service/<域>.js` 的 `*_METHODS` 清单
2. `api/<域>.js` 的入参/出参 schema
3. `logic/<域>/local.js` 与 `logic/<域>/remote.js` 的两套实现

漏改任何一处，装配期就会 `ServiceContractError`（这是有意的 fail-closed）。

## 现状

三个门面已定义（`board` / `terrain` / `connection`），装配点已能按形态注册。
除 `connection.describeDeployment()` 外，实现都是占位（抛 `NotImplementedError` 并写明迁移落点）。

## 部署形态判据（`deployment.js`，P3 起）

`DEPLOYMENT_MODES` / `DEPLOYMENT_SOURCES` / `isDeploymentMode()` / `describeDeploymentModes()`
是**选择器的判据部分**：合法值有哪些、某个值合不合法。合法性判定**委托** `api/connection.js`
的 `DeploymentModeSchema`（zod 枚举）—— 不在这里重抄字面量，避免两处必然漂移。

选择动作本身（读配置 → 选 local/remote 实现 → 注册）**不在这里**，在 `logic/assemble.js`：
service 一旦 import logic 就是反向依赖，双形态会立刻退化成"写死 local"（lint 拦）。
本文件零 I/O、零副作用，所以任何层都能安全 import 它来判值。

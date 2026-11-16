# `logic/` — 业务实现层（按域建子目录）

## 这一层是什么

**真正的业务**：状态机、事务边界、跨 DAO 的编排、错误语义。每个域一个子目录，
每个形态一个文件：`logic/<域>/local.js`、`logic/<域>/remote.js`。

外加**装配点** `assemble.js`：启动时按部署形态选实现并注册到 service 门面。

## 为什么装配点在这里（而不在 service/）

装配要 import 具体实现。若放在 `service/`，就形成 `service → logic` 的反向依赖，
接口层被实现细节绑死，双形态立刻失效。放 `logic/` 后方向天然正确：
`logic → service`（注册）＋`logic → logic`（实现），且装配本就是"一次性编排动作"。

## 形态从哪来（优先级从高到低）

1. 显式传 `mode`（自测/脚本）—— `source: 'explicit'`
2. 环境变量 `MINDCRAFT_DEPLOY_MODE` —— `source: 'env'`
3. `config/network.json` 的 `deployment.mode` —— `source: 'config'`
4. 默认 `local` —— `source: 'default'`

★ **不从 `servers.main.bind` 猜形态**：bind 只描述「服务端监听在哪」，推不出「面板与本机/远端的关系」。
猜出来的值会让排查看到假结论。目前 `config/network.json` 没有 `deployment` 字段，
所以真实生效的是 1/2/4，默认 local 与现状（bind=localhost）一致。

★ 非法值（例如 `lan`）**直接抛**，不静默回退 —— 回退会让运维以为切换生效了。
★ 矛盾（mode=remote 但 bind=localhost）**只告警不抛**：装配在启动路径上，抛异常会让面板起不来；
真正该失败的地方是 `connect()`（它本来就抛 NotImplemented）。

## 不该放什么（看到这些就是走错了）

| 走错的样子 | 正确去处 | 为什么 |
| --- | --- | --- |
| `db.prepare('SELECT …')` | `dao/` | SQL 只能有一个出口，否则索引/事务会分散 |
| `sock.emit('task:added', …)` | `controller/` | 业务不该知道协议长什么样 |
| `import { handleListJobs } from '../controller/…'` | 反过来：controller 调 service | 业务被通道绑死（lint 拦） |
| 从 `mindserver.js` 直接 import 现成函数 | 先迁 dao，再搬逻辑 | 那会让新层依赖"待迁入"的历史目录（lint 拦） |
| 在 `local.js` 里 `if (remote) …` | 两个文件各写一套 | 形态选择在装配点做，不在实现里做 |

## 只能 import 谁

- ✅ `../dao/**`、`../model/**`、`../service/**`（注册用）、`../api/**`（契约类型）
- ✅ 同层（`./board/local.js`）
- ❌ `../controller/**`、历史目录

## 现状（骨架期）

| 文件 | 状态 |
| --- | --- |
| `assemble.js` | **已实现**：形态解析 + 注册 + 自描述；重复装配会抛错 |
| `connection/local.js` | `describeDeployment()` **已实现**；`connect`/`disconnect` 占位 |
| `connection/remote.js` | 全部占位（含 `describeDeployment`，它会返回"我是占位"的 warning） |
| `board/{local,remote}.js` | 占位，消息里写明"现役实现还在 `src/agent/library/board_store.js`" |
| `terrain/{local,remote}.js` | 占位，消息里写明迁移前置（先把 terrain3d 的 SQL 抽到 dao） |

**为什么占位也写得这么啰嗦**：占位消息就是迁移说明书。下一个人打开文件就知道
"现役实现在哪、要先把什么抽出去、为什么现在不能直接搬"。返回假数据才是最坏的选择 ——
它会把"没接上"伪装成"没有数据"。

# `src/` 后端分层骨架（六层）

> 立此结构的决策与理由见 [`docs/adr/ADR-0002-后端分层与service双形态.md`](../../../docs/adr/ADR-0002-后端分层与service双形态.md)。
> 本文件只解决一件事：**你手上的代码该落在哪一层**。

```
src/
├── api/          契约层     zod schema + 事件注册表（"长什么样"，不说"怎么做"）
├── controller/   协议适配   socket/HTTP 入参解析·校验·调 service·组装返回
├── service/      接口层     门面 + 注册机制（双形态：local / remote 可替换）
├── logic/        业务实现   按域建子目录；含装配点 assemble.js
├── dao/          SQL 出口   只此一处写 SQL
└── model/        数据结构   entity/（表行）+ dto/（传输）+ errors.js
```

依赖方向**只许向下**（箭头 = 可 import）：

```
controller ──► service ──► model
     │            ▲          ▲
     └──► api ────┘          │
logic ──► dao ───────────────┘
  └────► service（装配/注册）
```

规则由 `mindcraft/eslint.config.js` 的 `no-restricted-imports` **强制**（不是口头约定）。
`npm run lint` 会拦下越界 import，报错消息里写明了"你应该去哪一层"。

## 五分钟决定树：我该改哪一层？

| 你想做的事 | 去这一层 | 走错的典型症状 |
| --- | --- | --- |
| 加/改一个字段的形状、范围校验 | `api/` | 在 controller 里手写 `if (typeof x !== 'string')` |
| 把 socket 事件接到业务上 | `controller/` | 在 `mindserver.js` 里直接写业务分支 |
| 让某个能力"换一套实现"（本地/远程） | `service/`（门面）＋`logic/<域>/{local,remote}.js` | controller 里 `if (mode === 'remote')` |
| 写业务规则、状态机、事务边界 | `logic/<域>/` | controller 或 dao 里出现业务 if |
| 写 SQL | `dao/` | 任何其它层出现 `SELECT` / `db.prepare` |
| 定义表行结构 / 传输结构 | `model/entity/` / `model/dto/` | 把数据库行直接返给前端 |
| 加一个错误类型 | 业务语义错误→`api/`；分层/流程错误→`model/errors.js` | 到处 `throw new Error('随便写')` |

## 本轮边界（重要，别误读）

- 本骨架**只建结构与纪律，没有搬任何业务代码**。六层里除了 `connection.describeDeployment()`
  与注册机制本身，其余方法都是**显式未实现**（抛 `NotImplementedError` 并写明迁移落点）。
- `src/agent/**`、`src/mindcraft/**`、`src/models/**`、`src/process/**`、`src/utils/**`、
  `src/sim/**`、`src/infra/**` 是**历史代码，本轮不动**（约 61% 的代码量，见 ADR-0002）。
  它们**不受**新方向规则约束 —— 因为它们本来就跨层互相 import，硬套规则会让 lint 立刻全红，
  而正确做法是"迁一层、收一层"。
- 因此：**新功能往六层里写；老代码按域逐块迁入**，不要为了"结构好看"去大改老文件。

## 怎么确认规则真的在生效

```bash
cd mindcraft
printf "import { findJobs } from '../dao/board_dao.js';\n" > src/controller/_probe.js
npx eslint src/controller/_probe.js     # 期望：no-restricted-imports 报错
rm src/controller/_probe.js             # 验完删掉，探针不入库
```

各层细则见各自目录的 `_README.md`。

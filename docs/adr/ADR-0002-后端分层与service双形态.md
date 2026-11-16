# ADR-0002 后端分层与 service 双形态

- 状态：**Accepted**（用户 2026-11-16 拍板「六层全建，并预留 service 接口层」；骨架已落地，业务尚未迁入）
- 日期：2026-11-16
- 适用仓：子仓 `mindcraft`（`src/api|controller|service|logic|dao|model`）＋父仓 `docs/adr/`
- 相关记录：[ADR-0001](ADR-0001-联邦身份与本地状态所有权.md)（联邦身份与单一写者）、`docs/audit-r11/`（本轮审计）
- 决策人：项目所有者；记录：compose-ops（t32）

---

## 1. 为什么立这份记录

用户要求"六层全建，不搞以后再说"，并明确后续有**局域网联机 / 远程联机双形态**。
这两件事都满足 ADR 门槛（难逆转：目录结构与依赖方向一旦被绕过就再也收不回来；
无上下文会费解：为什么 service 层现在就要、为什么 controller 不许碰 dao；
有真实取舍：抄 GoFrame 到什么程度、老代码重构到什么范围），因此立此记录。

**本记录只定"骨架与纪律"，不定业务实现**。业务迁移是后续逐块进行的事，
每一块迁入时若与本记录的边界冲突，先 amend 本记录，不允许代码静默漂移。

---

## 2. 已核实的现状（2026-11-16 实测，作为事实基线）

| # | 事实 | 证据 |
|---|---|---|
| 2.1 | 后端代码几乎全在"历史目录"，无分层 | `src/agent`（53,380 行）、`src/mindcraft`（8,867 行）、`src/models`、`src/utils`、`src/process`、`src/sim` 等，合计 **68,646 行 = JS 总行数的 97.4%**（总 70,511 行，`wc -l` 口径） |
| 2.2 | 其中「agent/library」一块独占 **39,866 行 = 56.5%** | `find src/agent/library -name '*.js' \| xargs wc -l` |
| 2.3 | 本轮新建的六层骨架共 **1,623 行**（含注释/README 说明） | `find src/{api,controller,service,logic,dao,model} -name '*.js'` |
| 2.4 | 跨层互相 import 已是常态（无任何机制约束） | 例：`src/process/agent_process.js:5` `import { logoutAgent } from '../mindcraft/mindserver.js'`；历史目录里这类引用普遍存在 |
| 2.5 | `eslint src` 本已是 **0 problems**（190 文件），并有两条硬门 | `npm run lint` exit 0；`lint:hard` 钉 `no-undef=0` / `no-floating-promise=0`；`lint:ratchet` 钉 `src/ 0≤0` |
| 2.6 | zod 已是依赖且为 **v4**（`^4.6.7`），自带 `z.toJSONSchema` | `mindcraft/package.json`；实测 `typeof z.toJSONSchema === 'function'` |
| 2.7 | 已有 UI 产物管线（`web-dist` + `MANIFEST.json` 构建期校验） | `mindcraft/Dockerfile:84-105`（T10） |
| 2.8 | 已有进程生命周期与脚本入口 | `src/process/`（`agent_process.js`/`proc_lifecycle.js`）、`package.json` 的 `start`/`test`/`gate` 等 |
| 2.9 | 联机形态现状：主服与测试服都绑本机（SEC-02 方案 A） | `config/network.json` 的 `servers.main.bind = "localhost"` |
| 2.10 | `config/network.json` **没有** `deployment` 字段（不描述形态） | 该文件只含 `servers.{main,test}.bind/whiteList/onlineMode/...` |

> ★ 关于任务里提到的"61%"：本轮实测 `agent/library` 占 **56.5%**、`agent` 整体占 **75.7%**、
> 全部历史目录占 **97.4%**（口径：`*.js` 行数）。数字随快照变化，故本记录采用"实测值 + 口径"，
> 不复述一个无法追溯的百分比。**结论不受影响**：老代码是绝大多数，且本轮不重构。

---

## 3. 决策

### 3.1 建六层（`api` / `controller` / `service` / `logic` / `dao` / `model`）

| 层 | 一句话职责 | 只能 import |
|---|---|---|
| `api/` | 契约：zod schema + 事件注册表（"长什么样"） | `model/` |
| `controller/` | 协议适配：解析→校验→调 service→组装返回 | `api/`、`service/`、`model/` |
| `service/` | 接口层：门面 + 注册机制（双形态可替换） | `model/`、`api/` |
| `logic/` | 业务实现（按域建子目录）＋装配点 `assemble.js` | `dao/`、`model/`、`service/`、`api/` |
| `dao/` | SQL 唯一出口 | `model/` |
| `model/` | 叶子：`entity/`（表行）+ `dto/`（传输）+ `errors.js` | 什么都不 import |

依赖方向由 `mindcraft/eslint.config.js` 的 `no-restricted-imports` **强制**（不是口头约定），
每层报错消息都写明"你应该去哪一层"。验证方法写在 `eslint.config.js` 顶部与 `src/README.md`：
临时写一条越界 import → 期望 `no-restricted-imports` 报错 → 删掉。

### 3.2 service 接口层现在就建（不是"以后再说"）

**理由：双形态是既定需求，而"可替换实现"必须在第一次写实现之前就把接缝留出来。**
若先按 local 写死业务、以后再抽接口，等于把每个调用点都改一遍；而那时业务已长进
controller/路由/事件处理器里，抽取成本与风险都远高于现在留 200 行骨架。

机制（`service/registry.js`）：

- `defineService(name, methods)` 生成**门面**（方法由清单生成，漏实现会被注册检查拦）
- `registerService(facade, impl, {implName})` 在装配期注入；**方法不齐 ⇒ `ServiceContractError`**
- **未注册就调用 ⇒ `ServiceNotRegisteredError`**，消息直接指向 `logic/assemble.js` 的 `assemble()`
- **重复注册 ⇒ 抛错**（两处装配入口抢注册是缺陷，不静默覆盖）

形态选择（`logic/assemble.js` 的 `resolveDeploymentMode`，优先级从高到低）：
显式参数 → `MINDCRAFT_DEPLOY_MODE` → `config/network.json` 的 `deployment.mode` → 默认 `local`。

- **非法值直接抛**（`lan` 之类），不静默回退 —— 回退会让运维以为切换生效了；
- **不从 `servers.main.bind` 猜形态**：bind 只描述服务端监听，推不出"面板在本地还是远端"。
  用它推形态会产出假结论（2.10 说明该字段当前根本不存在）；
- **矛盾只告警不抛**（mode=remote 但 bind=localhost）：装配在启动路径上，抛异常会让面板起不来，
  真正该失败的地点是 `connect()`。

远程实现本轮**只留占位**（`logic/<域>/remote.js` 抛 `NotImplementedError` 并写明缺哪四项决策：
通路形态 / 身份 / 可达性 / 失败语义）。**不编造协议**——编出来的协议会变成事实标准，
等真协议定下来要么兼容它、要么破坏性迁移。

### 3.3 装配点放 `logic/` 而不是 `service/`

装配要 import 具体实现。若放 `service/`，就形成 `service → logic` 的反向依赖，
接口层被实现绑死，双形态立刻失效。放 `logic/` 后方向天然正确：`logic → service`（注册）
＋`logic → logic`（实现）；且装配本就是一次性的"启动编排"，属于业务范畴。

---

## 4. 借鉴 GoFrame 了什么

| GoFrame 的做法 | 本仓对应 | 为什么值得抄 |
|---|---|---|
| `api/` 契约优先（`api/xxx/v1/*.go` 定义请求/响应） | `api/<域>.js` 的 zod schema | 两个通道（socket/HTTP）共用一份校验，避免"每个通道各写一份然后漂移" |
| controller 只做适配（不写业务） | `controller/<域>_controller.js` 固定四步 | 业务与协议解耦；换协议不改业务 |
| dao 是 SQL 唯一出口 | `dao/<域>_dao.js` + 列名来自 model | SQL 分散是索引/事务失守的根源 |
| 依赖单向、`internal/` 分层 | 六层 + `no-restricted-imports` 强制 | 靠自觉一定腐化，靠 lint 不会 |
| service 层做接口抽象 | `service/` 门面 + 注册 | 正好对上"双形态可替换"这个既定需求 |

## 5. 没抄什么（以及本仓的替代物）

| GoFrame 的机制 | 为什么不抄 | 本仓的替代 |
|---|---|---|
| `gf gen` 代码生成（契约→结构体/文档） | 生成物入库 ⇒ 契约有"两份真相"，忘记重新生成就漂移；本仓单语言（Node），生成器收益低 | **zod 4 的 `z.toJSONSchema()`**（`api/json_schema.js`）：schema 改了导出自动跟着变，现算不落盘 |
| `packed` 资源打包（把静态资源打进二进制） | 本仓已有成熟管线，重复造一套反而多一个失败点 | 已有 `mindcraft/web-dist` + `MANIFEST.json` 构建期校验（Dockerfile T10） |
| `cmd/` 命令骨架 | 本仓已有进程生命周期与脚本入口，再加一层壳只是搬家 | `src/process/`（agent_process / proc_lifecycle）＋ `package.json` 的 `start`/`test`/`gate*` |
| `internal/` 包可见性（靠语言强制） | JS 没有包级可见性 | 用 eslint `no-restricted-imports` 模拟（弱一些，但可测、可读、可报错） |

---

## 6. 迁移边界（本轮不做什么）

**本轮只建骨架与纪律：没有搬任何业务代码，`mindserver.js` 与 `src/agent/**` 一行未改。**

- 历史目录（`agent` / `mindcraft` / `models` / `utils` / `process` / `sim` / `infra`，合计 97.4% 的 JS 行）
  **不受**新方向规则约束 —— 它们本来就跨层互相 import，硬套规则会让 `eslint src` 立刻全红；
  而"为了让 lint 变绿去改业务代码"是本记录明确禁止的做法。
- 每个域迁移的顺序固定为：**SQL 先进 `dao/`** → 状态机搬进 `logic/<域>/` → 把旧入口改成调 service
  → 删旧路径。**迁移完成前，旧路径是唯一真相**，不允许新旧两套实现同时活着
  （本仓有过 `chests.json` 与 `flow_store` 两份账本并存、最后互相矛盾的历史）。
- 迁入时，`model/entity/board_job.js` 与 `board_store.js` 的 `CREATE TABLE` 必须逐列对齐；
  DAO 落地后删掉 `board_store.js` 里那份 SCHEMA，**只留一处**。

### 6.1 骨架期的"未实现"纪律

除 `connection.describeDeployment()` 与注册机制本身，六层里的业务方法都抛 `NotImplementedError`，
消息里写明"现役实现在哪、迁移前置是什么"。

**明确禁止**返回假数据（`[]`、`{pending:0}`）：那会把"没接上"伪装成"没有数据"，
是本仓历史上最贵的一类假修复（如 `keep=0` 曾被当成"不清理"）。

---

## 7. 怎么验证这套东西真的成立（本轮实测）

| 验证 | 命令 | 结果 |
|---|---|---|
| 方向规则不误伤现有代码 | `npx eslint src` | **exit 0 / 0 problems**（190 文件，与骨架前基线一致） |
| 规则真的会拦（4 条探针） | 临时写 `controller→dao`、`service→logic`、`dao→service`、`model→service` 各一行 import | 4 条全部 `no-restricted-imports` 报错，消息点名该去哪层；删掉探针后恢复 0 problems |
| 注册机制行为 | 临时脚本跑 18 项断言 | **18/18 通过**：未注册调用⇒`ServiceNotRegisteredError`；非法形态值⇒抛（不静默回退）；local/remote 装配各就位；重复装配⇒抛；remote 占位⇒`NotImplementedError`；reset 后回到未注册 |
| 语法 | `node --check` 全部新文件 | 全过 |
| 没碰坏东西 | `node tools/unit_all.mjs` | **165/165 脚本通过，5 跳过**（与骨架前一致） |
| 硬门/棘轮未退化 | `npm run lint:hard` / `npm run lint:tools` | `no-undef=0 / no-floating-promise=0`；`src/ 0≤0`、`tools/ 272≤272` |

---

## 8. 后果与风险

**好处**：契约与实现解耦，双形态可替换；SQL 只有一个出口；依赖方向可机械检查；
新功能有明确落点（不再"随手塞进 mindserver.js"）。

**代价与风险**：

1. **骨架期有"空壳感"**：6 层只有 1,623 行，业务仍全在老路径。缓解：占位消息即迁移说明书。
2. **规则只覆盖新六层**：老代码不受约束，可能出现"新层守规矩、老层照旧"的双轨期。
   缓解：迁移一块、收一块；`src/README.md` 写明这个边界。
3. **`no-restricted-imports` 靠相对路径匹配**：若有人用 Node 的 `#imports` 别名或动态
   `import()` 拼字符串，规则拦不住（动态 import 的 specifier 是表达式）。缓解：本仓未启用
   别名；评审时留意动态 import。
4. **`model/` 是所有人都依赖的叶子**：一旦有人往里面塞业务函数，环的风险与"什么都能装"的筐化
   会同时出现。缓解：`model/_README.md` 明写"什么都不 import、只放形状"。

## 9. 被推翻/演进时怎么办

- 六层若被证实过重（例如 `logic` 与 `service` 长期只有一一对应、没有第二套实现），
  合并两层需**新 write 一份 ADR 并标本记录 `Superseded by ADR-####`**，正文保留；
- 远程形态若先落地成"经现有 ViaProxy 实例"的形态，需在 §3.2 补充通路决策后再写实现，
  不允许先写代码后补记录。

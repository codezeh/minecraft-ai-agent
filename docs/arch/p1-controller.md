# P1 记录：controller 拆分（move-only）

> 任务书：`docs/arch/tasks/p1-controller.md`｜设计：`docs/arch/00-分层设计.md` §2/§3/§8、ADR-0002
> 执行：controller-owner｜日期：2026-11-16｜详细证据：`docs/audit-r11/fix-probe-rest.md` §12

## 1. 做了什么

把 `mindcraft/src/mindcraft/mindserver.js`（3908 行）里**按域**的入站 socket 处理器搬到
`mindcraft/src/controller/`，**正文一字节未改**；`mindserver.js` 只剩装配（HTTP/socket.io 装配、
启动顺序、逐域注册），**3908 → 2949 行（-959）**。

事件守恒：33 个字面 `socket.on('ev')` + 10 个 `fedOn` + 4 个 `diagRelay` = **47 个事件处理器**，
`0 丢失`；`socket.on(` 出现次数 **40 = 40**（拆后 mindserver 6 处含 5 处注释，+ controller 34 处）。

## 2. 九个新文件

| 文件 | 内容 | 原行区间 |
|---|---|---|
| `system_controller.js` | `get-profiles` / `get-profile` | 2452-2461 |
| `session.js` | 每连接小工具工厂：`isPanelConnection`/`requirePanel`/`knownAgent`/`ackFn` | 2479-2530 |
| `identity_controller.js` | 6 个 `identity-*` 事件 | 2463-2477 + 2532-2761 |
| `federation_controller.js` | 8 个 `federation:*` + `events:since`/`events:stats` | 2763-2790 |
| `server_controller.js` | `server-status/start/stop/log` + `shutdown` | 2792-2827 + 3288-3352 |
| `agents_controller.js` | 9 个 agent 生命周期/设置/订阅事件 | 2829-2977 + 3130-3286 + 3403-3419 |
| `channel_controller.js` | `connect-agent-process`/`login-agent`/`disconnect`/`chat-message`（+ `bindAgentChannel`） | 2979-3128 |
| `messaging_controller.js` | `send-message`/`bot-output`/`get-output`/`agent-event` | 3354-3401 |
| `relay_controller.js` | 原 `registerMapRelay` 整体：`request-map`/`request-terrain` + 4 个诊断 relay | 3776-3875 |

跟随代码走的两处可变状态（同名同初值）：`curAgentName` → `channel_controller.js`、
`taskModeShutdownFired` → `server_controller.js`。

## 3. 关键设计：依赖注入（不是 import）

`src/controller/**` 不许 import 历史目录（eslint `no-restricted-imports`：`../mindcraft/**` 等），
`src/**` 也不许有环（`tools/module_cycle_unit.mjs`）。所以 controller **不 import 任何业务实现**：
装配点每条连接构造 `controllerDeps`（73 个键，含 `createSession(...)` 展开的 4 个每连接工具），
controller 用 `const { … } = deps;` 取它**真正用到**的名字。

好处：① handler 正文逐字可保；② 这一层能用假 deps 离线驱动；③ 将来换成 service 调用时，
只有 controller 内部那几行变，装配点不动。

每个 controller 文件都用**裸块 `{ … }`** 包住搬来的正文 —— 为了让它在 `io.on('connection')`
里的 8 空格缩进保持原样，从而 sha256 可与拆分前逐字节对比。**不要缩进它**。

## 4. 验收（实跑）

| 门 | 结果 |
|---|---|
| `npx eslint src`（整仓） | **0 problems**（`no-undef` 抓出 1 个真漏并已修） |
| `node tools/unit_all.mjs` | **165/166 通过**，5 跳过；唯一红 `web_dist_manifest_unit`（他人改了 `web/src/**` 未重建产物，见 §6） |
| 根仓 `node scripts/tests/ops-regression.mjs` | **ALL PASS: 194 / 0** |
| `node --check` × 10 个改动文件 | 全过 |
| 逐字节等价（13 段切片） | 全过（sha256 表见台账 §12.3） |
| 注入对账（73 键 vs 各域解构清单） | 0 缺失 |
| 启动冒烟（真起 server + 真连客户端，每域至少一发） | **13/13**，无未捕获异常 |

## 5. 改了 10 个测试（判据未变，只换抽查对象）

任务书允许"同步改测试并说明"。原则：**正则/语义一字不改**，只把"在哪个文件里查"换到事件的新归属；
凡"必须证明在握手门后"的，改成断言**装配关系**（注册调用落在 `io.on('connection')` 回调体内），
语义等价且更严。逐文件清单见台账 §12.6。

## 6. 唯一红的归属（不是本单引入）

| 红 | 归属 |
|---|---|
| `web_dist_manifest_unit` | web 侧另一单改了 `web/src/**` 但未重建 `web-dist` 产物（源码指纹对不上）。本单未碰 `web/` 任何文件；重建属那一单的收尾（`cd web && npm run build && node ../mindcraft/tools/sync_web_dist.mjs`） |

拆分前基线（13:52 实测）`164/165`，唯一红就是这条 ⇒ **本单没新增红**。
中间曾出现 `162/166`：那是同一时刻 P2 dao 收口把 board SQL 搬进 `src/dao/board.js`、对方测试还没跟上
造成的 3 条 board 红（三者都不读 `mindserver.js`/`src/controller/**`）；对方修好后复跑恢复绿色。
`165 → 166` 是 `tools/` 新增 `*_unit.mjs` 被自动纳入，不是本单加的。

## 7. 没搬的部分（有意）

9 个 HTTP 路由（`/api/vault/*` ×7、`/api/config` ×2）、静态与 SPA 回退、出站广播与 1 Hz 轮询、
限流/幂等表、通道与凭据实现、身份/人表/联邦/events 的实现函数、启动顺序与关停入口。
理由逐条写在台账 §12.7（一句话：它们不是"入站协议适配"，且多为模块级状态 / 单测直接 import 的出口）。

## 8. 回退

`git checkout -- src/mindcraft/mindserver.js` + 删除 9 个新 controller 文件；测试改动可一并 `git checkout`。
本单未提交任何 commit（按任务书要求）。

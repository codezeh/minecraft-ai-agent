# t7 —— 一条真实 Minecraft 回归（新建 bot → 入服 → 跟随 → 采集核对背包 → 取消 → 停服校验备份）

**结论先说**：这条回归**已经能一条命令重跑**，`35/38` 断言通过、**3 条红**，红的三条都是真机跑出来的
**真实缺陷**（不是测试写错、也不是放宽了断言）。停服 + 冷备 + 三维度校验（步骤 5）**全绿**。

```
命令（Windows PowerShell 5.1；本机没有 pwsh）：
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e.ps1 -Scenario firstnight

排查时加 -KeepRun（失败时本来也会自动保留运行目录）：
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e.ps1 -Scenario firstnight -KeepRun
```

日志位置（运行目录 `data/tmp/e2e/firstnight/`）：

| 文件 | 内容 |
| --- | --- |
| `scenario-firstnight.log` | 步骤 1~4 的逐条 PASS/FAIL（由 `mindcraft/tools/e2e_first_contact_live.mjs` 产出） |
| `agent.log` / `agent.err.log` | 真 agent 进程（`node main.js`，含 mindserver + bot）的完整日志 |
| `server.log` | 测试服（Paper 1.21.8）日志 |
| `scenario-backup.log` | 冷备（`scripts/backup-world.ps1 -Mode Cold`）输出 |
| `scenario-verify-backup.log` | 校验（`scripts/verify-world-backup.ps1`）输出 |
| `dataroot/backups/world-<stamp>/` | 真实备份产物（独立数据根，**不碰** `data/server`） |

---

## 1. 这条回归到底测什么

用户 2026-11-20 的取舍：远程部署/后端分层/寻路重写都先不做，时间花在这条**真实端到端**上，
并且**模型回复用固定输入（stub）**，让它测的是游戏与任务行为，而不是模型这次答得怎么样。

实现（三个文件，全部新增，未改动生产路径）：

| 文件 | 作用 |
| --- | --- |
| `scripts/e2e.ps1`（改） | 新增场景 `firstnight`：`Invoke-FirstNightScenario` + `Test-FirstNightManifestWorlds`；ValidateSet 与调度一并接上 |
| `mindcraft/tools/e2e_first_contact_live.mjs`（新） | 步骤 1~4：起真 agent、面板驱动、断言跟随/采集/取消 |
| `mindcraft/tools/fixtures/mock_llm.mjs`（新） | 本地 **OpenAI 兼容**固定回复端点（真实适配器 `gpt.js` 走自定义 url 分支），**不需要任何 API key** |

为什么用"本地 mock 端点"而不是加一个假模型适配器：加适配器会进 `src/models/` 的产品启动路径，
而 mock 端点只替换"模型说了什么"，其余（prompter → 命令解析 → 权限 → 动作层 → 作业状态机 →
面板事件）全是**生产代码**。

---

## 2. 逐条断言（第 16 跑实测，35/38）

### 步骤 1 新建 bot 入服（全绿）
- `PASS` 面板能连上 mindserver（握手 token 门后） —— port=18093
- `PASS` 新 bot「E2EBot」入服（服务端 `list` 能看到）
- `PASS` 面板状态里有这只 bot（`state-update` 收到 `gameplay.position`）
- `PASS` 面板 `agents-status` 里 `in_game=true` 且 `socket_connected=true`
- `PASS` 服务端坐标可读（`data get entity Pos`）
- `PASS` **面板位置与服务端坐标一致**（Δ=0，误差 < 2 格）

### 步骤 2 跟随（全绿）
自然语言「跟着我」走 stub 模型；无尽跟随的可取消性另用命令文本覆盖（原因见 §4）：
- `PASS` 起点距离 ≥ 8 格（d=14）
- `PASS` 面板发「跟着我」→ 消息被接单
- `PASS` **固定模型输入真的驱动了游戏行为**：她走到玩家身边（14 → 3.1 格）
- `PASS` stub 被真实调用且命中「跟着我」规则（回复 `!goToPlayer("E2EPlayer", 3)`）
- `PASS` 命令文本 `!goToPlayer` → ack 带 jobId + `state=accepted`
- `PASS` 作业外壳进入 `running`
- `PASS` 距离收敛到 4.5 格内（起点 15.1 → 2.9）
- `PASS` 目标再挪 ~13 格后**再次收敛**（14.2 → 3.0）—— 这才叫"持续收敛"
- `PASS` 作业外壳走过 `accepted → running → 终态`
- `PASS` 任务结束后她**真的停手**（4 秒内位移 0 格）

### 步骤 3 采集并核对背包
- `PASS` 场地：RCON 真的把橡木放进世界（setblock 回包计数）
- `PASS` 采集前背包基线可读（`clear <bot> <item> 0` 只数不清）
- `PASS` 面板发「砍4块木头」→ 消息被接单
- `PASS` **背包 oak_log 真的 +4**（服务端统计：0 → 4）← 硬事实
- `PASS` **采集数量符合请求**（要 4 块，实测增量 4）
- `PASS` stub 给出了 `!collectBlocks` 命令（固定输入）
- `PASS` 命令文本 `!collectBlocks("木头", 4)` → ack 带 jobId + accepted
- `PASS` 作业终态 `succeeded`，序列 `accepted → running → succeeded`
- **`FAIL`** 步骤3b 目标未被上一单吃光（增量 > 0） —— 12 → 12（增量 0）

### 步骤 4 取消任务
- `PASS` 长任务 `!collectBlocks("木头", 64)` 已接单
- `PASS`/`FAIL` 长任务是否真的在执行（`action.isIdle=false`）—— 跑与跑之间会翻转（见 §5 缺陷 2）
- **`FAIL`** **`job:stop` → 作业被取消** —— stop 前状态已是 `succeeded`（`settledBy=reply`），ack `{ok:false}`
- **`FAIL`** 取消后 12 秒内不再产生新采集量 —— 23 → 28（**增量 5**，取消之后她还在挖）

### 步骤 5 停服 + 冷备 + 三维度校验（全绿）
- `PASS` 停服前 agent 进程已收掉、bot 已从 `list` 消失
- `PASS` 正常停服（RCON `stop` → java 自己退出，世界被正常保存）
- `PASS` 备份源与真存档隔离（运行目录不在 `data/server` 下）
- `PASS` 冷备成功（`backup-world.ps1` exit 0）
- `PASS` manifest 三个维度都 `included=true`（world / world_nether / world_the_end）
- `PASS` `verify-world-backup.ps1` 全部通过（exit 0）
- `PASS` 备份含维度 world / world_nether / world_the_end（各一条 PASS）
- `PASS` 重置后世界 = 模板世界（逐文件 sha256）

> 三维度能成立的前提：模板 `server.properties` 是 `allow-nether=false`（下界不会生成），
> 本场景只改**运行目录里的副本**为 `true`，模板不动（其它场景不需要下界）。

---

## 3. 隔离口径（一条都没破）

- 服务端跑在 `data/tmp/e2e/firstnight`（模板世界的副本），端口 `25566 / 25576 / 18093`；
- bot 记忆/任务板走 `MC_BOTS_ROOT=<run>/bots`，世界走 `MC_WORLD_DIR=<run>/world`；
- 冷备用**独立数据根** `MINDCRAFT_DATA_ROOT=<run>/dataroot`，其中 `dataroot/server` 是指向运行目录的
  junction ⇒ 备份读到的是**本次测试的世界**，`data/server`（真存档）一个字节都没碰（有断言）；
- 备份保留策略只作用于这个独立目录，`data/backups` 里既有的备份（含 11/16 那份）不会被动。

---

## 4. 跑通过程中修掉的"测试夹具"问题（不是产品 bug，但会让人误判）

1. **面板 token 不能读 token 文件**：mindserver 启动后 `hardenTokenFileAcl()` 收紧 ACL，
   同机其它进程读 `<run>/.mindserver-token` 是 **EPERM**（产品有意为之）。做法：自己生成 token，
   经 `MINDSERVER_TOKEN` 交给 `main.js`（`handshakeToken = env || makeToken()`），面板用同一份握手。
   —— 注意 `MINDSERVER_TOKEN` 后面会被 mindserver 改成 **agentToken** 再传给子进程，这是两份凭据，别混。
2. **面板连得太早**：`main.js` 起来后 ~1~2 秒 mindserver 才 listen，第一次握手必然
   `websocket error`。改成"重试到 90 秒截止"，并把最后一次真实错误打出来。
3. **自动行为抢 action 槽**：模板服 `difficulty=normal` + `spawn-monsters=true` ⇒ 她每 8 秒被史莱姆
   打死一次；板调度器的"空闲自己找事做"还会每 3 秒下 `obtain:stone_pickaxe` 并真去跑。
   修法（都在夹具侧、都已留断言）：起 agent 前 `peaceful` + `doMobSpawning=false` + 白天；
   给齐石镐/石斧/面包（`planNeeds` 四条前提都不成立就不会下单）；清掉开局误排的板单并断言
   "7 秒内不再下单"。
4. **`!followPlayer` 会把回合占死**：它是无尽跟随，自然语言路径又不产生 jobId（t4 的作业判据只认
   `!命令` 文本）⇒ 没法 `job:stop` ⇒ 后面每条消息只排队不执行（实测：两条采集指令收到但从未执行，
   背包恒 0）。所以自然语言那条改用**有限**命令 `!goToPlayer`，无尽跟随的可取消性交给命令文本路径。
5. **`data get block` 用错**：它只对方块实体（箱子/熔炉）有效；方块存在性用 `setblock` 回包判断。
6. **手造"孤立 3 格柱子"不是树**：`collect_planner` 会判 `NO_TARGET（跳过 8 处）`。
   改成真树形状（泥土根 + 4 格树干 + 树叶冠）并 `save-all` 等待同步后，
   `felling-plan`/`plan` 正常（`layers:4, planned:4, skipped:0`），她走过去真的砍到了。

---

## 5. 三条红 = 三个真实缺陷（**没有放宽断言**）

### 缺陷 1：面板作业外壳与"指令有没有执行"脱钩（步骤 4a）
`mindserver_proxy._runInstruction` 里 `respondFunc()` 内部的 `guardTurn()` **不 await**
`handleMessage` ⇒ `respondFunc` 立刻 resolve ⇒ `_succeedJob(..., settledBy:'reply')` 立刻把作业
记成 `succeeded`。实测：两条采集指令**收到但从未执行**时，作业照样
`accepted → running → succeeded`，`detail` 是默认的"执行完成"。
后果：`job:stop` 在毫秒级就"太晚"（作业已终态 ⇒ `ack ok:false`）。
> 这与 t5 的结论一致并更极端：`succeeded` 只证明"回合结束了"，**不能**当成"采集成功"。

### 缺陷 2：长任务仍在跑，作业已是 succeeded（步骤 4 `isIdle` 时红时绿）
同源缺陷 1。表现为"已接单 → 已成功"与 `action.isIdle=false` 同时成立，面板上会自相矛盾。

### 缺陷 3：取消之后她还在挖（步骤 4b）
`取消瞬间 23 → 12 秒后 28（+5）`。因为 `job:stop` 根本没能落到"取消"（作业已终态），
所以动作没有被打断 —— 用户看到的"停止"没有真的停手。这是**最该修的一条**（对应产品承诺
"接单 → 执行 → 结果（含停止与重试）"）。

### 附带：`!collectBlocks` 的 count 语义（步骤 3b 的连带红）
第 15 跑要 4 块却拿了 16 块（第 16 跑正好 4 块），超量会把后续目标吃光 ⇒ 3b 增量 0。
这条在两次跑之间**不稳定**，所以判据写成"增量应 = 请求值（±0）"，超量即红。

---

## 6. 复现要点（给人接手时看）

- 本机只有 Windows PowerShell 5.1；`java` **不在 PATH**，e2e 的 `Resolve-Java` 按
  `.tools/jdk*/bin/java.exe` 解析（不要改成依赖 PATH）。
- 跑之前确认 25566/25576/18093 没被占（残留 java 会让整轮在 FATAL 里直接退出，这不是测试失败）。
- `scripts/e2e.ps1` 是 **UTF-8 with BOM + CRLF**（PS 5.1 读无 BOM 的 UTF-8 会当 ANSI，整片中文变乱码
  ⇒ 解析直接炸）。改这个文件时别把 BOM 弄丢。
- `-Scenario all` **不含** `firstnight`（它要起 agent 进程 + 跑冷备，耗时远长于其它三个）。

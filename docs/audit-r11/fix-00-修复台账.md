# r11 修复总台账（79 个根因）

- **权威清单**：`docs/audit-r11/00-全局扫描报告.md`（79 个独立根因 = 78 项代码/配置修复 + 1 项环境核对）。
- **状态口径来源**：`docs/audit-r11/fix-verify.md`（t13 独立复核，逐条打开 `file:line` 核对 + 跑测试反证）。**本文件不新增任何未经验证的结论**，所有状态与 t13 逐条一致。
- **施工台账**（每条的实现细节与取舍）：`fix-acl.md`、`fix-net.md`、`fix-core-killchain.md`、`fix-core-rest.md`、`fix-probe-p0.md`、`fix-probe-rest.md`、`fix-terrain-perf.md`、`fix-web-p0.md`、`fix-web-rest.md`、`fix-compose-isolation.md`、`fix-compose-rest.md`、`fix-backup-ops.md`。
- **生成本文件的任务**：`t14`。
- **约束**：本轮未 `git commit` / `git push`；未跑 `-Apply`、任何备份/发布/provision/restore-drill/compose-smoke 脚本；未写生产存档。

---

> ## ⚠ r13 最终状态（2026-11-16，用户决策：**启动路径零门禁**）—— 先读这一段
>
> **双击 `启动面板.bat` 直接起：不检查 ACL、不检查 RCON、不问任何问题。** 本文 §0/§3/§4/§8 里
> 「必做」「会被挡在启动外」「不做 = 一直 fail-closed」这些说法记录的是 **r11/r12 时点的"门禁时代"**，
> **已被 r13 推翻**。下表是"你读到什么 → 现在的事实"：
>
> | 你可能读到 | **现在的事实（r13）** |
> |---|---|
> | §4.1「收紧 ACL —— **必做**，且要跑两次」 | **可选加固**。不跑：面板照起、功能照用、没有任何提示要求你做 |
> | §4.2「轮换 RCON 口令」 | **可选，建议但非必须**（当前 `server-ip=127.0.0.1`，25575 不对局域网监听） |
> | §3#3「SEC-03 门禁 `exit 1` / 面板可能直接被挡在启动外」 | **该门禁已删除**。这一段现在不会发生 |
> | §8.2「ACL 门禁 fail-closed（EXIT=1）」 | 那是 **r12 时点**的真机证据，证明的是**已经删掉的代码**。保留作历史 |
> | §8.4#1「不做 = 门禁会一直 fail-closed 挡住面板启动」 | **已作废**（那句话在 r12 之前成立）。不做 `-Apply` 的唯一后果见 §9.4 |
> | `-AllowUnprotectedAcl` / `-AllowUnprotectedRcon` / `-StrictAcl` | **参数已删除**（逃生门随门禁一起删了）。传了会报"找不到参数" |
> | provision / release 里的 ACL 步骤 | **本来就没有**，r13 复核确认两文件零 ACL 调用 |
>
> **当前事实、理由、保留了什么、敞着的风险**：见本文末尾 **§9（r13：启动路径零门禁）**。
> **代码侧复核与全量证据**：见 `fix-verify.md` §13（r13 复核）。

---

## 0. 摘要

| 四态 | 条数 | 占比 |
|---|---:|---:|
| **已修** | **78** | 98.7% |
| **部分修** | **1** | 1.3% |
| **未修** | **0** | 0 |
| **无法验证** | **0** | 0 |
| 合计（去重后独立根因） | **79** | 100% |

> **本表是「返工后」的当前状态**（2026-11-15 20:45，见 §7 返工收口）。
> 返工前（t14 时点）是 **77 已修 / 2 部分修 / 0 / 0**；t19 把 CORE-11 的「`present` 恒 true」那半修掉后变成 **78 / 1 / 0 / 0**，唯一剩余的部分修是 **SEC-05**。
> 正文各表里凡标「部分修」的 CORE-11 行，均已在 §7 说明其闭合方式；历史结论保留原文以便对照，不做事后改写。

**一句话结论**：79 个根因里 77 个完整落地、2 个"根因已关但报告要求的加强项未做"（SEC-05、CORE-11），**无一条未修**；4 条历史"声称已修但没落地"的回归项（WEB-08/PERF-06、WEB-02、SEC-03、OPS-19）本轮**全部真落地**且有 grep 级反证。回归面全绿（`ops-regression 195/0`、`unit_all 165/165`、`vue-tsc` 干净、29 个 ps1 解析全过、三套 `docker compose config` exit 0）。

**还剩什么**：① 2 条部分修的收尾（各 1 行级改动）；② 9 条低/中低新风险（t13 审出，见 `fix-verify.md` §8）；③ **6 类要在你自己机器上做的动作**（见 §4）—— 这些是 agent 按禁令不能代做的（改你的真实 ACL / 改你的口令 / 重启你的服务端）。

> ★ **r13 更正**：这 6 类里原来的"**必做**"只有 ACL 一项，**现在也是可选的**（用户决策：启动路径零门禁）。
> 现行口径：① ACL 收紧 = **可选加固**（§4.1）；② RCON 口令轮换 = **可选，建议但非必须**（§4.2）；
> ③ 其余（重启服务端/面板让配置生效、依赖与产物）= 只有你**改了对应配置/源码**时才需要。见 §9。

> 说明：报告原始 82 个 ID，3 组同根因合并（`PERF-03→PERF-02`、`PERF-06→WEB-08`、`OPS-08→SEC-03`），故下表 **79 行**，合并项在行内标注「含 XXX」。

---

## 1. 总账：79 个根因逐条

> 列说明：**严重度**取报告 §1.3 校准后口径；**改动位置**是本轮真正改了代码的地方（文件:行，行号以当前工作树为准）；**验证方式**是本轮实际跑过的检查（没有跑的写"静态核对"）；**证据**指向 `fix-verify.md` 的对应节 + 施工台账。

### 1.1 安全（11 条）

| # | ID | 严重度 | 状态 | 改动位置 | 验证方式 | 证据 |
|---:|---|---|---|---|---|---|
| 1 | **SEC-01** | 高 | 已修 | `scripts/harden-credentials-acl.ps1:79`（`$dirTargets` 扩到 8 个，含 `server`/`server\plugins`）、`:42-46`（目录收口默认执行）、`:49-53`+`:340`（`-DenyPluginsWrite` 纵深） | 静态核对 + `acl-regression 27/0/1skip` + PS 解析 | `fix-verify.md` §2；`fix-acl.md` |
| 2 | **SEC-02** | 高 | 已修（方案 A） | `config/network.json`（`bind: "all"`→`"localhost"`）、`server/server.properties:54`（`server-ip=127.0.0.1`）、`server/server.properties.example:59`（同步）、`scripts/provision.ps1`（新增第 4 步 `Invoke-Sec02BindConvergence`） | 静态核对 + **实测 `node mindcraft/tools/server-net.mjs show` → `✓ 已一致`（bind=localhost，目标/实际均 127.0.0.1）** + PS 解析 | `fix-verify.md` §2；`fix-net.md` |
| 3 | **SEC-03**（含 **OPS-08**） | 中 | 已修 | `scripts/harden-credentials-acl.ps1:64-75`（`config\*.json/.yml/.yaml` 入 `$fileTargets`）、`:220-227`（通配展开后由 `-Apply` 真写）、`:102-121`（"DACL 与父目录一致⇒从未 Apply"判定）；`scripts/start-panel.ps1:344-390`（体检升级为 `exit 1` 门禁 + `-AllowUnprotectedAcl` + 退出码 3/4/5/1 分类）—— **★ r12/r13：这一段门禁已从 `start-panel.ps1` 整段删除**（启动路径零门禁，见 §9；`harden` 侧改动全部保留，`start-panel` 侧已无 ACL 代码） | 静态核对 + `ops-regression 195/0` + `acl-regression 27/0` | `fix-verify.md` §2、§7、§13；`fix-acl.md` |
| 4 | **SEC-04** | 中 | 已修 | `scripts/backup-world.ps1:181-215`（配置侧放宽一律 `exit 1`；`-ExcludeSecrets:$false` 也拒；唯一明文通道 `-IncludeSecrets`）、`:936-946`（`rcon.password=` 抹空入包）、`scripts/lib/backup_config.ps1:55`（`secretsRelaxRequested`） | 静态核对 + 反证"仓内无调用方传该参数" | `fix-verify.md` §2；`fix-backup-ops.md` |
| 5 | **SEC-05** | 中 | **部分修** | `scripts/deny-rcon-25575-in.ps1:14-22`（删"已轮换 48 位"假断言）、`:68-110`（`Get-RconPasswordAudit` 运行时读长度）、`:268`/`:393`（`-Verify` 与安装后调用） | `ops-regression` 含该项断言 + PS 解析 | `fix-verify.md` §2、§9.1；`fix-net.md` |
| 6 | **SEC-06** | 低 | 已修 | `mindcraft/src/mindcraft/mindserver.js:1129-1136`（`sanitizeChatRelayPayload` 白名单）、`:3078-3083`（转发点用净化后的 payload + `dropped` 告警） | 静态核对 + `unit_all 165/165` | `fix-verify.md` §2；`fix-probe-rest.md` |
| 7 | **SEC-07** | 低 | 已修 | 服务端 `mindcraft/src/mindcraft/mindserver.js:904/906`（TTL 5min / 上限 1000）、`:922`（60s unref 清扫）、`:959-973`（真清扫 + LRU 淘汰）、`:998-1024`（`parseControlArgs` 倒数第二参）、`:1053-1078`（命中只回放）；客户端 `web/src/api/ack-core.mjs:64/135`、`web/src/api/socket.ts:13/192` | 静态核对 + `vue-tsc` 干净 + `unit_all` | `fix-verify.md` §2；`fix-probe-rest.md`、`fix-web-rest.md` |
| 8 | **SEC-08** | 低 | 已修 | `mindcraft/src/mindcraft/auth_gate.js:330`（`MC_VERSION_RE`）、`:340-345`（`isUsableMinecraftVersion` 唯一真值）、`:358-371`（值级过滤走同一 `dropped` 路径）；`mindserver.js:2325-2336`（assets 解析同判定 + 回退 `1.21.8`） | 静态核对 + `unit_all`（含 13 例正则用例） | `fix-verify.md` §2；`fix-probe-rest.md` |
| 9 | **SEC-09** | 低 | 已修 | `mindcraft/src/agent/speak.js:3`（`randomUUID`）、`:199`（`tts_<uuid>.mp3`）、`:200`（`{ flag: 'wx' }`） | 静态核对 + `unit_all` | `fix-verify.md` §2；`fix-core-rest.md` |
| 10 | **SEC-10** | 低 | 已修 | `mindcraft/package.json`（`overrides.mineflayer-utils.mineflayer = "$mineflayer"` + 说明）、`mindcraft/package-lock.json`（-41 行纯删除同步） | `npm ls mineflayer --all` 只剩 4.39.0 | `fix-verify.md` §2；`fix-backup-ops.md` |
| 11 | **SEC-11** | 待确认→环境性观察 | 已修（环境核对完成，判定**不改**） | 无代码改动；结论与 5 层证据链 | 静态核对（`icacls`/SID 解析链已在台账内记录） | `fix-verify.md` §2；`fix-net.md` §4 |

### 1.2 性能（13 行 = 15 个 ID，2 组合并）

| # | ID | 严重度 | 状态 | 改动位置 | 验证方式 | 证据 |
|---:|---|---|---|---|---|---|
| 12 | **PERF-01** | 高 | 已修 | `mindcraft/src/agent/mindserver_proxy.js:196-275`（整段重写：SQL bbox/LOD/行数上限/切片让出）；`mindcraft/src/agent/library/terrain3d.js:990-1065`（`surfGrid`） | 静态核对 + `unit_all`（terrain3d 用例） | `fix-verify.md` §3；`fix-probe-p0.md` |
| 13 | **PERF-02**（含 **PERF-03**） | 高 | 已修 | `mindcraft/src/agent/library/executor.js:30-33/59`（只用增量扫描、`SCAN_R = SCAN_MAX_RADIUS` 唯一口径）、`:1062`/`:1134`（`scanSphereIncremental`）；`terrain3d.js:743+`（增量扫描）、`:159-161`/`:890-905`/`:872`（列缓存 + 精确失效） | 静态核对 + `unit_all`（含 terrain3d/path3d 用例） | `fix-verify.md` §3；`fix-terrain-perf.md` |
| 14 | **PERF-04** | 中 | 已修 | `mindcraft/src/agent/library/executor.js:458-470`（每步只查一次列）；`mindcraft/src/agent/library/query_safe.js:236-241`（复用 `opts.column`，缺省走缓存） | 静态核对 + `unit_all` | `fix-verify.md` §3；`fix-terrain-perf.md` |
| 15 | **PERF-05** | 中 | 已修 | `terrain3d.js:1291`（`pruneFails`）、`:1326-1355`（`startFailPruner`，unref）、`:1161`（有限 TTL）；`mindserver_proxy.js:507-515`/`:386`（**真调用点**）/`:594`（停止）、`:243-250`（`readFailsInBox` 限 3000） | 静态核对（重点核"生产有无调用者"） + `unit_all` | `fix-verify.md` §3；`fix-probe-p0.md` |
| 16 | **PERF-07** | 中 | 已修 | `mindcraft/src/agent/library/heartbeat_loop.js:52-95`（失败计数/退出条件/告警限流）；`agent.js:1351-1370`（生产传 `shouldStop` + `maxConsecutiveFailures: 30` + `warnRepeatMs`） | 静态核对 + `unit_all` | `fix-verify.md` §3；`fix-core-rest.md` |
| 17 | **PERF-08** | 中 | 已修 | `mindcraft/src/agent/history.js:404-421`（只序列化一次、去 `indent=2`）、`:476-486`（紧凑 JSON）；`agent.js:73`（500ms 窗口）、`:1470`（`saveMemoryQuietly`）、`:1498`、`:1511`（`flushMemoryNow`） | 静态核对 + `unit_all` | `fix-verify.md` §3；`fix-core-rest.md` |
| 18 | **PERF-09** | 低（原中低） | 已修 | `mindcraft/src/agent/library/board_client.js:45`（`DIRTY_MAX=512`）、`:119-136`（消费侧 `delete` + 上限兜底） | 静态核对 + `unit_all`（board 用例） | `fix-verify.md` §3；`fix-terrain-perf.md` |
| 19 | **PERF-10** | 低（原中低） | 已修 | `mindcraft/src/agent/library/outcome.js:39`（`MAX_LOG_CHARS=64KB`）、`:80+`（写入侧截断：头 1/4 + 尾 3/4） | 静态核对 + `unit_all` | `fix-verify.md` §3；`fix-terrain-perf.md` |
| 20 | **PERF-11** | 中低 | 已修 | `scripts/backup-world.ps1:474-587`（写 zip 那趟算哈希：`ReplaceHashes` + `sampleHashes`）；`scripts/verify-world-backup.ps1:311-316`（默认跳整包）、`:415-435`（比抽样 / 旧备份回退）、`-Deep` | PS 解析 + 静态核对 | `fix-verify.md` §3；`fix-backup-ops.md` |
| 21 | **PERF-12** | 低 | 已修 | 新增 `web/src/stores/clock.ts`（全站唯一 1 Hz）；`web/src/stores/agents.ts:342-347`、`web/src/stores/world.ts:807`、`web/src/components/IdentityPanel.vue:24/53`、`web/src/components/ChatStream.vue:118-127`（`v-if`）、`agents.ts:153`（聊天上限 200） | `vue-tsc` 干净 + 静态核对 | `fix-verify.md` §3；`fix-web-rest.md` |
| 22 | **PERF-13** | 低 | 已修 | `mindcraft/src/agent/library/terrain_view.js:46-61`（一次遍历 + 一次除法装箱，取消 16384 次字符串键） | 静态核对 + `unit_all` | `fix-verify.md` §3；`fix-terrain-perf.md` |
| 23 | **PERF-14** | 低 | 已修 | `mindcraft/src/agent/history.js:158-162`（`turns.map(t => ({...t}))` 浅拷贝） | 静态核对 + `unit_all` | `fix-verify.md` §3；`fix-core-rest.md` |
| 24 | **PERF-15** | 低 | 已修 | `mindcraft/src/mindcraft/mindserver.js:172-187`（指纹剔除 `sampledAt`、保留 `sampleStale`）、`:194-216`（相同则跳 + 10s 心跳 + 单订阅者 try/catch）、`:219-221`（`forceNextStateBroadcast`） | 静态核对 + `unit_all` | `fix-verify.md` §3；`fix-probe-rest.md` |

### 1.3 核心逻辑（17 条）

| # | ID | 严重度 | 状态 | 改动位置 | 验证方式 | 证据 |
|---:|---|---|---|---|---|---|
| 25 | **CORE-01** | 高 | 已修 | `mindcraft/src/agent/conversation.js:339`（判空守卫）、`:332-337`（`end()` try/catch）、`:366-378`（`endAllConversations` 逐会话 try/catch）；`mindcraft/src/agent/commands/index.js:563-581`（try/**catch**/finally + `commandFailureLine`） | 静态核对 + `unit_all` | `fix-verify.md` §4；`fix-core-killchain.md` |
| 26 | **CORE-02** | 高 | 已修 | `mindcraft/src/agent/agent.js:96-122`（`installAgentCrashGuards`）、`:130-133`（模块求值期安装 + `_isAgentSubprocess`）；`guardTurn:1407-1422` 接 `:582/:732/:1335`；`conversation.js:51-55` `_safeTurn` 接 `:92/:151/:175/:491`；`mindserver_proxy.js:191/408/437/515`（`.catch`） | 静态核对 + `unit_all`（含 runtime_survival 用例） | `fix-verify.md` §4；`fix-core-killchain.md` |
| 27 | **CORE-03** | 高 | 已修 | `mindcraft/src/mindcraft/mindcraft.js:34`（`pending_creates`）、`:85-108`（同步段占坑，在 await 前）、`:191-194`（finally 无条件释放）、`:335-338`（只读快照） | 静态核对 + `unit_all`（竞态用例） | `fix-verify.md` §4；`fix-core-killchain.md` |
| 28 | **CORE-04** | 中 | 已修 | `mindcraft/main.js:6`（引入 `toInt/toBool/parseJsonEnv`）、`:78-140`（全部 env 覆盖项类型化）；`mindcraft/src/utils/env_flags.js:87+`（统一实现） | 静态核对 + `unit_all` | `fix-verify.md` §4；`fix-core-rest.md` |
| 29 | **CORE-05** | 中 | 已修 | `mindcraft/src/agent/mindserver_proxy.js:100-103`（不提前置 `connected`）、`:112-116`（断线清定时器）、`:130-139`（重连走 `_reregister`）、`:533-560`（退避 + 上限 + `cleanKill`） | 静态核对 + `unit_all` | `fix-verify.md` §4；`fix-probe-p0.md` |
| 30 | **CORE-06** | 中 | 已修 | `mindserver_proxy.js:275-283`（失败回 `{ok:false,reason}`）、`:475-500`（`_replyFullState`）；`mindserver.js:3610+`（`isFreshStateHit`）、`:3677-3700`（命中才写 / 否则沿用上一帧 + `sampleStale:true`） | 静态核对 + `unit_all` | `fix-verify.md` §4；`fix-probe-p0.md`、`fix-probe-rest.md` |
| 31 | **CORE-07** | 中 | 已修 | `mindcraft/src/agent/agent.js:290`（初始化）、`:1557-1590`（幂等闩 + `applyEndSideEffects` 移出判定函数）；`mindcraft/src/agent/tasks/tasks.js`（同处副作用删除） | 静态核对 + `unit_all` | `fix-verify.md` §4；`fix-core-rest.md` |
| 32 | **CORE-08** | 中 | 已修 | `mindcraft/src/agent/agent.js:833-861`（唯一回合入口 + `_turnChain` 串行）、`:863-875`（`_runTurnExclusive` 维护 `_turnBusy`） | 静态核对（含"有无 await 自等"死锁面核查） + `unit_all` | `fix-verify.md` §4、§8；`fix-core-rest.md` |
| 33 | **CORE-09** | 低（原中） | 已修 | `mindcraft/src/models/prompter.js:150-175`（同步 try/catch，失败 warn 不带走进程） | 静态核对 + `unit_all` | `fix-verify.md` §4；`fix-core-rest.md` |
| 34 | **CORE-10** | 中 | 已修 | `mindserver_proxy.js:475-500`（路径走 `botsRootOf()`、`Buffer.byteLength`）；`mindcraft/src/agent/history.js:422/461/491`（同字节口径） | 静态核对 + `unit_all` | `fix-verify.md` §4；`fix-probe-p0.md` |
| 35 | **CORE-11** | 中 | **已修**（t14 时点为部分修；t19 返工后闭合，见 §7.2） | `mindcraft/src/agent/tasks/tasks.js:287`（`this.task_id = task_data?.task_id ?? null`）；`mindcraft/src/agent/mindserver_proxy.js:409`（`_taskStateOf`：`present=!!task?.data`、`name`/`type`/`startedAt` 三态）、`:339`（回调改用该 helper，判据**只此一处**） | 静态核对 + `core11_task_state_probe 16/16` + `unit_all` | `fix-verify.md` §4、§9.1；`fix-core-rest.md`；`fix-probe-rest.md` §10；本文件 §7.2 |
| 36 | **CORE-12** | 中 | 已修 | `mindcraft/src/mindcraft/mcserver.js:186-215`（`String(serverVersion ?? '')` + 后一位必须是 `.` + 可读错误 + auto/显式分流） | 静态核对 + `unit_all` | `fix-verify.md` §4；`fix-core-rest.md` |
| 37 | **CORE-13** | 低 | 已修 | `mindcraft/src/agent/conversation.js:112`（`MAX_WAIT_TIME_LIMIT=5min`）、`:153-160`（`Math.min(×2, 上限)`） | 静态核对 + `unit_all` | `fix-verify.md` §4；`fix-core-rest.md` |
| 38 | **CORE-14** | 低 | 已修 | `mindcraft/src/agent/agent.js:1114-1124`（`routeResponse(source, res, { internal: is_internal })`） | 静态核对 + `unit_all` | `fix-verify.md` §4；`fix-core-rest.md` |
| 39 | **CORE-15** | 低 | 已修 | `mindcraft/main.js:20-30`（`parseJsonFile`）、`:57-71`（`task_id` 不存在显式报错）、`:150-185`（逐 profile `continue` + 汇总）、`:182/207/218`（`shutdownAndWait` 后再退） | 静态核对 + `unit_all` | `fix-verify.md` §4；`fix-core-rest.md` |
| 40 | **CORE-16** | 低 | 已修 | `mindcraft/src/mindcraft/mindserver.js:3668-3673`（兜底 timer 提到 `Promise.race` 外层 + unref）、`:3705-3713`（`finally` 里 `clearTimeout` + 置 null） | 静态核对 + `unit_all` | `fix-verify.md` §4；`fix-probe-rest.md` |
| 41 | **CORE-17** | 低 | 已修 | `mindcraft/src/agent/agent.js:658-706`（`bot?.entity` 守卫 + `death_pos` 纯数字快照 + 独立 `nowPos` 比距离 + `landmarks` 传快照） | 静态核对 + `unit_all` | `fix-verify.md` §4；`fix-core-rest.md` |

### 1.4 前端 / API（20 条）

| # | ID | 严重度 | 状态 | 改动位置 | 验证方式 | 证据 |
|---:|---|---|---|---|---|---|
| 42 | **WEB-01** | 高 | 已修 | `web/src/stores/world.ts:162-376`（16+ 个 `normalize*Row`）、`:419` 等（`normRows` 接入）；`web/src/main.ts:31-37`（`app.config.errorHandler`）；新增 `web/src/components/ErrorBoundary.vue` + `web/src/App.vue:101`（包 `RouterView`）；各面板 `?? []` | `vue-tsc` 干净 + 静态核对 | `fix-verify.md` §5；`fix-web-p0.md` |
| 43 | **WEB-02** | 高 | 已修 | `web/src/stores/agents.ts:506`（判锁）→`:519`（**await 前置位**）→`:525`（await）→`:536-543`（finally 按结果释放）；`:554-574`（`retryAgentAction` 同口径）；`web/src/views/SetupView.vue` | `vue-tsc` 干净 + 静态核对 | `fix-verify.md` §5、§7；`fix-web-p0.md` |
| 44 | **WEB-03** | 中 | 已修 | `web/src/stores/agents.ts:97-100`（`_lastError/_lastErrorAt` + 只读 getter）、`:105-113`（`setError`/`clearError` 唯一写入口）、`:450`（过期判定）、`:768` 等调用点 | `vue-tsc` 干净 | `fix-verify.md` §5；`fix-web-rest.md` |
| 45 | **WEB-04** | 中 | 已修 | `web/src/stores/agents.ts:738`（`terrainSeq`）、`:772`（取号）、`:774-793`（超时置 `settled` 丢迟到回执）、`:796-803`（seq + owner 双裁决）、`:741`（`invalidateTerrainCache`）、`:534/:569`（断线/销毁时清） | `vue-tsc` 干净 + 静态核对 | `fix-verify.md` §5；`fix-web-rest.md` |
| 46 | **WEB-05** | 中 | 已修 | `web/src/stores/board.ts:82`（`boardSeq`）、`:91-94`（500ms 尾随防抖）、`:110/114`（旧回执丢弃）、`:100/119`（`dirtyWhileLoading` 补一次） | `vue-tsc` 干净 | `fix-verify.md` §5；`fix-web-rest.md` |
| 47 | **WEB-06** | 中 | 已修 | `web/src/stores/config.ts:145-177`（`assertConfigResponse`）、`:179`（`assertSaveResponse`）、`:190-216`（`call<T>(path, guard)`，`:216` 不再 `as T`）；`web/src/views/SettingsView.vue`（`meta` 提 `computed`） | `vue-tsc` 干净 | `fix-verify.md` §5；`fix-web-rest.md` |
| 48 | **WEB-07** | 中 | 已修 | `web/src/stores/world.ts:652-660`（`MAX_EVENTS_VIEW=1000` + `slice` 裁剪）、`:575`（裁剪标记）、`:253-255`（`payloadText` 预算）；新增 `web/src/components/world/EventTime.vue` | `vue-tsc` 干净 | `fix-verify.md` §5；`fix-web-rest.md` |
| 49 | **WEB-08**（含 **PERF-06**） | 中 | 已修 | `web/src/components/TerrainCanvas.vue:459`（**补上 `addEventListener('visibilitychange')`**）、`:479`（成对 remove）、`:466/480`（相机 `change`）、`:481-484`（卸载作废分帧）；新增 `web/src/api/render-loop.ts`（脏标记按需渲染） | `vue-tsc` 干净 + `grep -rn visibilitychange` 得 459/479 成对 | `fix-verify.md` §5、§7；`fix-web-p0.md`、`fix-web-rest.md` |
| 50 | **WEB-09** | 低 | 已修 | `web/src/stores/terrain.ts:120-137`（复用同一 `Uint8Array`）、`:138-150`（一次 for 求 min/max）、`:168`（数值 Set 键） | `vue-tsc` 干净 | `fix-verify.md` §5；`fix-web-rest.md` |
| 51 | **WEB-10** | 低 | 已修 | `web/src/components/QuickCommands.vue:20-23`（玩家名白名单正则）、`:41-45`（校验与提示）、`:48-79`（唯一 `buildCommand` + 参数类型白名单）、`:95+`（`{cmd,args}` 结构） | `vue-tsc` 干净 | `fix-verify.md` §5；`fix-web-rest.md` |
| 52 | **WEB-11** | 低 | 已修 | `web/src/stores/agents.ts:360`（`connect` 时 `chatGap=false`）、`:380`（断开时置 true） | `vue-tsc` 干净 | `fix-verify.md` §5；`fix-web-rest.md` |
| 53 | **WEB-12** | 低 | 已修 | `web/src/stores/agents.ts:178/225`（`void request(...'listen-to-agents')` 走 ack 层）、`subscribe()`/`armSubscribeWatch()` | `vue-tsc` 干净 | `fix-verify.md` §5；`fix-web-rest.md` |
| 54 | **WEB-13** | 低 | 已修 | `web/src/stores/world.ts:728`（`SECRET_KEY_RE` **无 `$` 锚**，包含即脱敏）、`:730-739`（递归 `redactPayload`） | `vue-tsc` 干净 + 正则核对 | `fix-verify.md` §5；`fix-web-rest.md` |
| 55 | **WEB-14** | 低 | 已修 | `web/src/views/VaultView.vue:70-78`（文案与判据改"字节"）；`web/src/stores/vault.ts:135-137`（`TextEncoder().encode().length`） | `vue-tsc` 干净 | `fix-verify.md` §5；`fix-web-rest.md` |
| 56 | **WEB-15** | 低 | 已修 | `web/src/stores/vault.ts:109-116`（`Array.isArray` + `typeof name === 'string'` 兜底 + 占位名） | `vue-tsc` 干净 | `fix-verify.md` §5；`fix-web-rest.md` |
| 57 | **WEB-16** | 低 | 已修 | `web/src/views/SettingsView.vue`、`web/src/components/world/StockPanel.vue`、`FederationPanel.vue`、`TeamPanel.vue`（模板可见 `**` → `<strong>`/`<b>`） | 反证：四文件"排除注释行"扫描，模板内 `**` **0 命中** | `fix-verify.md` §5；`fix-web-rest.md` |
| 58 | **WEB-17** | 低 | 已修 | `web/src/components/StatusCard.vue:20/46/56`（统一用归一后的 `g`，模板 `g?.biome`/`fmt(g?.health)`）；`InventoryGrid.vue`、`TerrainView.vue` 同步 | `vue-tsc` 干净 | `fix-verify.md` §5；`fix-web-rest.md` |
| 59 | **WEB-18** | 低 | 已修 | `web/src/stores/diag.ts:10-23`（`eventDetail` 落库预计算）、`:226/246`（成功分支清 `lastError`）；`web/src/views/DebugView.vue:57-63`（`copy()` try/catch + 三类文案） | `vue-tsc` 干净 | `fix-verify.md` §5；`fix-web-rest.md` |
| 60 | **WEB-19** | 低 | 已修 | `web/src/App.vue:88/91`（`role="alert" aria-live` + 关闭按钮 `aria-label`）；`web/src/views/SettingsView.vue:684-686`（`role="dialog" aria-modal`）、`:206`（打开聚焦"取消"）、`:217`（Esc）、`:229-231`（焦点陷阱/归还）；`InventoryGrid.vue:48`（`aria-label`） | `vue-tsc` 干净 | `fix-verify.md` §5；`fix-web-rest.md` |
| 61 | **WEB-20** | 低 | 已修 | `web/src/stores/diag.ts:205`（`import.meta.env.DEV` 门）；`web/src/components/TerrainCanvas.vue:99-124`（模块级 `WeakMap` 取代 `(x as any)._cap`） | `vue-tsc` 干净 | `fix-verify.md` §5；`fix-web-rest.md` |

### 1.5 运维 / 部署（18 行 = 19 个 ID，OPS-08 已并入 SEC-03）

| # | ID | 严重度 | 状态 | 改动位置 | 验证方式 | 证据 |
|---:|---|---|---|---|---|---|
| 62 | **OPS-01** | 高 | 已修 | 新增 `mindcraft/docker-compose.smoke.yml`（只覆盖 `/app/world`、`/app/bots` → `./tmp/smoke-<id>/…`）；`scripts/compose-smoke.ps1`（`Get-ComposeArgs` 覆盖 8 个调用点 + 三道 fail-closed 门禁 + 副本目录 finally 删 + `-SmokeId`） | **`docker compose -f base -f smoke config` exit 0**，两挂载源在 `tmp/smoke-abc12345/`，生产路径命中 **0** | `fix-verify.md` §6；`fix-compose-isolation.md` |
| 63 | **OPS-02** | 低 | 已修 | `mindcraft/docker-compose.yml`（viaproxy 镜像钉 `@sha256:d13530d2…c4b30c87` + 注释记 multi-arch digest） | **`docker compose --profile viaproxy config` exit 0**，`image:` 行含 digest；文件内 `latest` 0 命中 | `fix-verify.md` §6；`fix-compose-rest.md` |
| 64 | **OPS-03** | 中 | 已修 | `mindcraft/docker-compose.yml`（viaproxy：`user 1000:1000`、`read_only: true`、`tmpfs /tmp`、`cap_drop [ALL]`、`no-new-privileges`、`mem_limit 768m`、`cpus 1`、`HOME=/app/run` + `MaxRAMPercentage=70`） | **`config` 输出逐项命中**（第 78/80/84/90/99/102/104/107 行等） | `fix-verify.md` §6；`fix-compose-rest.md` |
| 65 | **OPS-04** | 中 | 已修 | `mindcraft/docker-compose.yml`（两服务 `restart: unless-stopped` + `logging json-file 10m×3`）；`mindcraft/Dockerfile`（仅注释，无语义改动） | **`config` 输出**：`:18-19/48/88-89/100` | `fix-verify.md` §6；`fix-compose-rest.md` |
| 66 | **OPS-05** | 中 | 已修 | `scripts/lib/backup_config.ps1:82-93`（`keep=0` 判非法、`1-365`、warning）；`scripts/backup-world.ps1:111`（`[ValidateRange(1,365)]`） | PS 解析 + `ops-regression 195/0` | `fix-verify.md` §6；`fix-backup-ops.md` |
| 67 | **OPS-06** | 中 | 已修 | `scripts/backup-world.ps1:709-745`（两级空间预检）、`:1251-1280`（去 `SilentlyContinue` + `Remove-Item -Stop` + `Test-Path` 回读 + 失败计数 → 非 0 退出） | PS 解析 + `ops-regression` | `fix-verify.md` §6；`fix-backup-ops.md` |
| 68 | **OPS-07** | 中 | 已修 | `scripts/harden-credentials-acl.ps1:28-34`（回滚两步说明）、`:262-285`（`-Rollback` 实现 + 逐项复验）、`:102-121`（DACL 与父目录一致判定）；`scripts/start-panel.ps1:635-645`（重建 token 后立即收紧 DACL） | PS 解析 + `acl-regression 27/0` | `fix-verify.md` §6；`fix-acl.md` |
| 69 | **OPS-09** | 中 | 已修 | `scripts/harden-credentials-acl.ps1:370-400`（`Test-FileReadWrite` 只判权限：开读/写句柄；`SharingViolation` 不算失败；不再 `ReadAllBytes`） | `acl-regression 27/0/1skip` | `fix-verify.md` §6；`fix-acl.md` |
| 70 | **OPS-10** | 中 | 已修 | `scripts/install-backup-task.ps1:57-137`（主判据=日志增长且只认本次之后的行；`LastRunTime` 基线；`LastTaskResult` 降为附注；三类结论文案） | PS 解析 + `ops-regression` | `fix-verify.md` §6；`fix-backup-ops.md` |
| 71 | **OPS-11** | 中 | 已修 | `scripts/provision.ps1:409-443`（`server\.provision-staging.jar` 同卷暂存 → sha256 复验 → `Move-Item` 原子 rename；本地拷贝与下载两条路） | PS 解析 + `ops-regression` | `fix-verify.md` §6；`fix-backup-ops.md` |
| 72 | **OPS-12** | 中 | 已修 | `scripts/release.ps1:705-729`（token 走 `-e`，不落盘）、`:222-230`（env-file `icacls` 收紧）、`:206-215`（清 >1h `t10-env-*`/`t10-body-*` 残留） | PS 解析 + `ops-regression` | `fix-verify.md` §6；`fix-backup-ops.md` |
| 73 | **OPS-13** | 低 | 已修 | `scripts/compose-smoke.ps1:473-483`（`node --input-type=module -e` 不落盘）、`:662-668`（清旧版遗留 `.mjs`）、`:946`（删除临时文件路径移除）+ 启动期"无双引号/纯 ASCII"自检 | PS 解析 + `ops-regression` + 静态核对 | `fix-verify.md` §6；`fix-compose-rest.md` |
| 74 | **OPS-14** | 低 | 已修 | `scripts/restore-drill.ps1:105`（`expectedAssertions=15`）、`:245-265`（verdict = 0 失败 **且** 条数相符）、`:261-263`（`expected`/`actual`/`assertionsMatched`）、`:787-790`（退出码由 verdict 单一决定） | PS 解析 + `ops-regression` | `fix-verify.md` §6；`fix-backup-ops.md` |
| 75 | **OPS-15** | 低 | 已修 | `scripts/install-backup-task.ps1:201-209`（`WindowsIdentity::GetCurrent().Name` + 回显 UserId + 用于 principal） | PS 解析 + `ops-regression` | `fix-verify.md` §6；`fix-backup-ops.md` |
| 76 | **OPS-16** | 低 | 已修 | `scripts/compat-lock.mjs:416-428`（写 `.tmp` → `fs.renameSync`；失败清 tmp + `fail()`） | `node --check` + `compat-lock-unit 11/11` | `fix-verify.md` §6；`fix-backup-ops.md` |
| 77 | **OPS-17** | 低 | 已修 | `scripts/lib/backup_config.ps1:148-163`（追加前 >1MB 轮转成 `backup-auto.log.1`，只留 1 份） | PS 解析 + `ops-regression` | `fix-verify.md` §6；`fix-backup-ops.md` |
| 78 | **OPS-19** | 低 | 已修 | `scripts/stop-panel.ps1:11`（`$ErrorActionPreference='Stop'`）、`:18-25`（`Wait-EnterIfInteractive` 三条判据，**唯一** `Read-Host`）、`:39/44/63/70/93/173`（全部改走它） | `grep Read-Host` 在 stop-panel 仅 1 处 + PS 解析 | `fix-verify.md` §6、§7；`fix-backup-ops.md` |
| 79 | **OPS-20** | 低 | 已修 | 新增/改写 `scripts/docker-preflight.ps1:64-143`（4 个 rw bind mount 建/写/删探测；Linux+Core 比对属主 uid 与容器 uid 1000；失败 exit 1 + 两条修法）；`mindcraft/docker-compose.yml`（volumes 下注释讲 uid 1000 坑） | PS 解析 + 静态核对（**运行时未实测**） | `fix-verify.md` §6；`fix-compose-rest.md` |

---

## 2. 四类统计与清单

### 2.1 已修 78 条（返工后；t14 时点为 77 条）

即上表中除 **SEC-05** 之外的全部条目（按域：安全 9 / 性能 13 / 核心 17 / 前端 20 / 运维 18 + SEC-11 环境核对 1 = 78）。
其中 **CORE-11 由"部分修"升为"已修"**：t19 返工补上了 `present: !!task?.data` 与 `type`/`startedAt`（详见 §7.2）。

### 2.2 部分修 2 条（含"为什么只到这一步 + 谁来收尾 + 前置条件"）

#### ① SEC-05 —— RCON 口令断言

| 项 | 内容 |
|---|---|
| **已做** | 删掉头注释里"rcon.password 已从 32 位轮换为 48 位"的**假断言**（这是本条最危险的部分：注释谎报会让下一个人跳过复核）；新增 `Get-RconPasswordAudit`（只读长度、**绝不打印口令**、按 <16 / 16–47 / ≥48 分档），在 `-Verify` 与安装后两处调用并打印"实测 N 个字符" |
| **未做** | 报告要求的「`-Verify` 增加"口令长度 ≥48"第 5 项断言（`exit 5`）」；以及"真轮换口令" |
| **为什么没修** | ① `exit 5` 会**破坏退出码契约**：本脚本的退出码 0/1/2/3/4 是四种"规则是否生效"的结论，`start-panel.ps1` 的门禁按这四态分类打印修法（★ r12/r13 后那道门禁已删除，但**本脚本的退出码契约本身没变**，理由照旧成立）；把"口令强弱"混进同一码会让调用方误判成"规则没装好"。② "真轮换"要改 `server/server.properties` 并**重启服务端**，属运行期动作，按团队禁令 agent 不得代做 |
| **谁来收尾** | `exit 5` 断言：下一轮由脚本 owner（`scripts/` 写域）实现，建议**单独新增第 5 种退出码并同步改 `start-panel` 的分类 switch**（一次改两处），或维持现状（长度已可见、<16 已告警）。口令轮换：**用户亲手**（见 §4.2） |
| **前置条件** | 断言要先确定"≥48 还是 ≥32"的口径（实测 32 hex = 128 bit 熵，爆破不可行；报告写 ≥48 但没说明为何是 48）。建议先定口径再动退出码 |

#### ② CORE-11 —— 面板任务指示 —— **已闭合（t19 返工，2026-11-15）**

> 下表是 t14 时点的记录（保留原样对照）。**t19 已把"未做"两行做完并验证**，本条现为**已修**，详见 §7.2。

| 项 | 内容 |
|---|---|
| **已做（t14 时点）** | `tasks.js:287` `this.task_id = task_data?.task_id ?? null`（**写进构造函数**）⇒ `resetHellsKitchenProgress()` 从死代码复活、`prompter` 能读到 task_id、面板 `name` 由恒 `null` 变真 |
| **未做（t14 时点）** | 报告要求的「`present: !!agent.task?.data`」；「顺带给出 `type` 与 `startedAt`」 |
| ~~为什么没修~~ → **现已修** | 根因（`task_id` 从未赋值）已修；症状"任务指示恒 `present:true`"当时未修，因为 `agent.js:425` **无条件** `this.task = new Task(...)`（`data` 初值 `null`）。**t19 在 `mindserver_proxy.js:409` 新增 `_taskStateOf(agent)`，判据改为 `present = !!task?.data`，并补齐 `name`/`type`/`startedAt`；`:339` 的回调改为调用该 helper（判据只此一处）** |
| **谁来收尾** | ~~下一轮 core-agent~~ → **已由 t19 完成**（core-agent 写域） |
| **前置条件** | 无；`type`/`startedAt` 为**纯增量字段**，前端不读也无副作用（若将来显示"跑了多久"，须处理 `startedAt === null` 显示"—"） |

### 2.3 未修 0 条

无。79 条里**没有任何一条**落回"未修"。

### 2.4 无法验证 0 条

没有"状态存疑"的条目。但**有 8 类"代码已落地、运行时结论未取得证据"的断言**（属诚实边界，不是未修）：

| 断言 | 为什么没有运行时证据 | 已有最接近的证据 |
|---|---|---|
| OPS-01 烟测真的不碰生产存档 | 禁令：不得跑 `compose-smoke.ps1` | `compose config` 两挂载源都在 `tmp/smoke-<id>/`，生产路径命中 0 |
| OPS-03/20 容器内 uid 1000 能否写宿主 bind mount | 本机 Windows，Docker Desktop 的 uid 映射会掩盖问题；需原生 Linux | `user: 1000:1000` 在 config 输出中；preflight 探测已实现并自陈局限 |
| SEC-02 同网段真的连不上 | 需第二台机器 + 主动探测 | `bind: "localhost"` + `server-ip=127.0.0.1` + provision 回读收敛 |
| PERF-01/02/03/04 的改善倍数 | 需真机基线（`loopLagStats().windowMaxMs` 等） | 代码结构证据 + 实现方台账里的对比数字（未独立复测） |
| OPS-04 日志轮转真的封顶 | 需真跑容器 | `config` 输出 `max-size: 10m` / `max-file: "3"` 两服务都在 |
| OPS-10/12/14 计划任务冒烟 / 发布自检 / 恢复演练 | 均属禁令脚本 | 代码路径 + 参数化断言（`expectedAssertions=15`、verdict 单一决定退出码） |
| SEC-07 幂等**跨进程重启** | 设计上不跨（内存 Map） | 台账已声明为已知边界 |
| `-Apply` 后本机真实 ACL 形态 | 禁令：不得跑 `-Apply` | 清单/判据/门禁逻辑 + `acl-regression 27/0` |

### 2.5 已修但留有明确残余（5 条，非缺陷）

| ID | 残余 | 报告是否允许 |
|---|---|---|
| PERF-01 | 仍以 **base64** 传输（1.33× + 整串拷贝）、仍跑 agent 主线程（已按片 `setImmediate` 让出） | 是（报告把"改 ArrayBuffer / 移出主线程"列为并列加强项，会动面板契约） |
| PERF-11 | 未做"并行压缩 / 换 `tar` / 分卷" | 是（报告用"或"并列；台账列为未做项） |
| ~~CORE-02~~ | ~~第 8 处裸 async（`mindcraft/src/agent/modes.js:588`）未改，靠新增的进程级兜底"网"兜住~~ → **已闭合（t18 R7 顺带项）**：`modes.js:594` 改为 `const turn = agent.handleMessage(...)` + `turn.catch(...)`，并带 `mode=<name>` 场景标签、同步抛也接住。**全仓已无裸调 `handleMessage`**（见 §7.4 反证） | 报告只列 7 处；第 8 处已补，超出报告要求 |
| SEC-01 | `server\plugins` 的 Deny 写/删是**显式开关** `-DenyPluginsWrite`，默认关（Deny 优先级最高会把运营者自己挡在外面） | 是（报告"另加 Deny 作为纵深"未要求默认开） |
| SEC-04 | 脱敏实现是"口令值抹空"（`rcon.password=`）而非字面 `<REDACTED>` | 是（保密等价，恢复更友好） |

---

## 3. 回归风险：可能影响现有行为的改动 + "看到什么就说明是它"

> 用法：出现下表"现象"时，先按"是不是它"对号入座，再按"处置"走。**绝大多数是设计上的预期行为，不是 bug。**

| # | 改动 | 可能影响 | ✅ 观察到什么现象就说明是它 | 处置 |
|---:|---|---|---|---|
| 1 | **SEC-02 绑 localhost** | 局域网 / 手机 / 第二台电脑**连不进 25565**（这是修法本身，不是 bug） | 手机搜不到服务器；另一台机 `telnet <本机IP> 25565` 拒绝；`node mindcraft/tools/server-net.mjs show` 显示 `bind=localhost`、`server-ip=127.0.0.1` | 这是**用户拍板的方案 A**。要恢复联机**必须同时**换身份判据（`onlineMode:true` 或离线登录插件），只把 bind 改回 `all` 等于把 SEC-02 原样打开 |
| 2 | **SEC-01/03 ACL 收紧**（目录去写保读、`config\*` 收口）—— **r13：只有你自己跑过 `-Apply` 才会遇到本行** | 本机**其他账户/其他工具**可能写不进 `config/`、`backups/`、`logs/`、`web/`、`scripts/`、`server/plugins` | 编辑器保存 `config/network.json` 报"拒绝访问"；`git` 在其他账户下报权限；备份脚本写 `backups/` 失败；`robocopy`/同步工具报错 | 确认是**不是当前账户**在操作。**不跑 `-Apply` 就不会有这行**（r13：ACL 收紧是可选加固，见 §4.1/§9.4）。真跑过又要回滚，用 `scripts\harden-credentials-acl.ps1 -Rollback`（**两步都做**，只做 `/inheritance:e` 会更宽） |
| 3 | ~~**SEC-03 门禁 `exit 1`**~~ → **r12/r13：该门禁已删除，本行作废** | ~~面板可能直接被挡在启动外~~ → **不会发生**。启动路径上没有任何 ACL 检查、没有任何阻断 | **r13 实证**：本机"50 条过宽 ACE + `server\plugins` 可写"的状态下，`start-panel.ps1 -DryRun` 仍 **exit 0** 并跑完 `[0/4]`→`[4/4]`，输出里 `[门禁]`/`拒绝启动`/`AllowUnprotected*` **各 0 次**（`fix-verify.md` §13.4） | 无需处置。想看/想收 ACL 是**可选动作**（`scripts\harden-credentials-acl.ps1`，只读体检默认）；`-AllowUnprotectedAcl` 参数已删除，传了会报"找不到参数" |
| 4 | **SEC-04 拒绝 `-ExcludeSecrets:$false`** | CLI 语义变更：老写法从"生效"变"直接失败" | 备份脚本报「FAIL -ExcludeSecrets:$false 不是"要带明文口令"的写法…」并 exit 1 | 改用 `-IncludeSecrets`（唯一明文通道）。仓内已反证无调用方（定时任务走 `-FromConfig`） |
| 5 | **OPS-19 EAP 改 `Stop`** | `stop-panel.ps1` 遇到非致命错误**直接终止**（以前是继续） | 停止面板中途退出、退出码非 0、只打了半段流程 | 看报错行定位（EAP=Stop 会打印真实错误）。这是把"静默半途而废"换成"明确失败" |
| 6 | **OPS-05 `keep=0` 判非法** | 若有人把 `config/backup.json` 的 `keep` 设 0，不再"永不清理"而是回落 7 | `logs/backup-auto.log` 出现「keep=0 不被接受（0 **不代表**「不保留旧备份」）→ 用默认 7」 | 想只留 1 份请写 `keep: 1` |
| 7 | **OPS-06 空间预检 + 删除回读** | 空间不足时**拒绝备份**（不再硬着头皮压）；删除失败会让备份**退出码非 0** | 备份 exit 1 且提示剩余空间不足 / 「清理旧备份失败：world-…（常见原因：文件被占用/只读/安全软件锁定）」 | 腾空间或解除文件占用；被安全软件锁时把 `backups/` 加白 |
| 8 | **OPS-17 日志轮转** | `backup-auto.log` 到 1MB 后变 `backup-auto.log.1` | 你发现"历史日志不见了"——其实在 `.1`（只留 1 份，再涨就覆盖旧的 `.1`） | 需要长期留存请另做归档；这是防"日志把盘吃满" |
| 9 | **OPS-11 暂存 jar** | `provision.ps1` 中断会在 `server/` 留下 `.provision-staging.jar` | `dir server\.provision-staging.jar` 存在 | 可直接删除（它只是同卷暂存，`.gitignore` 已含 `*.jar`） |
| 10 | **OPS-12 token 走 `-e`** | 发布自检的容器里 token **不再**来自 env-file | 外部脚本若仍去读 `%TEMP%\t10-env-*.env` 里的 `MINDSERVER_TOKEN` 会拿不到 | token 只经 `docker run -e` 传入；env-file 只留 `MIND_SERVER_HOST`/`SETTINGS_JSON` |
| 11 | **OPS-14 退出码由 verdict 决定** | 演练"断言条数≠15"也会 FAIL（以前可能 exit 0） | `restore-drill` 报「期望 15 条 / 实际 N 条 ← 条数不符，这就是 FAIL 的原因」 | 说明真少跑了断言，要查演练脚本而不是忽略退出码 |
| 12 | **OPS-10 日志增长为主判据** | 计划任务冒烟判定口径变了：不再信 `LastTaskResult`。**（t14 时点的推论，已由 t22 修掉 → 见右列）** 当时读代码推出：冒烟先取 `$before`=当前行数（`install-backup-task.ps1:76`）再要求行数变多，若期间日志因 >1MB 被轮转成 `.1`，新文件行数必然小于 `$before` ⇒ 会误判"没启动" | 报「`logs/backup-auto.log` 没有新增行 —— 任务可能没被真正启动」，但备份其实跑了 | **已修（t22）**：判据换成**与轮转无关的证据**（`Get-BackupLogEvidence` + `Test-BackupLogAdvanced`：行数 / `CreationTicks` 文件身份 / mtime 前移 / `.1` 出现或变新 / 基线无文件→有），收尾改用 `if (-not $advanced)`（`:233`），成功文案带证据来源（`:254`）。仍可留意：若真报"没启动"，先看 `logs/backup-auto.log.1` 是否存在 |
| 13 | **OPS-02 镜像钉 digest** | 无法"顺手 `pull` 到新版" | `docker compose pull` 拉到旧 digest / 想升级时无从下手 | 升级必须**显式改 compose 的 digest**（这是可复现性的代价） |
| 14 | **OPS-03 viaproxy 只读 + uid 1000** | viaproxy 若需往 `/app/run` 以外写会失败 | viaproxy 容器起来就退出；日志显示权限/只读文件系统错误 | 已给 `tmpfs /tmp` 与 `HOME=/app/run`；其它路径需求要显式加卷 |
| 15 | **OPS-20 preflight 探测** | 目录不可写时 preflight **exit 1** | `docker-preflight.ps1` 报「**不可写** —— 容器内以 uid 1000 写这里，必然失败」 | 按提示 `chown -R 1000:1000`，或 compose 里启用 `user: "${HOST_UID:-1000}:${HOST_GID:-1000}"` |
| 16 | **OPS-01 烟测副本目录** | 烟测会建 `mindcraft/tmp/smoke-<id>/`，正常在 `finally` 删除 | 强杀后可能残留 `mindcraft/tmp/smoke-*` | 直接删（里面只有一次性副本，**不含**生产数据） |
| 17 | **PERF-05 定期清 fail 表** | 失败记忆有 10 分钟 TTL，且每 5 分钟真删过期行 | 地图上"历史红点"变少 / 老失败点消失 | 预期行为（表不再无限膨胀）；诊断要长期留存请另存事件流 |
| 18 | **PERF-15 指纹跳过推送** | 内容不变时最多 10s 才推一次 | 面板数值长时间不动时"看着像没刷新" | 用 10s 心跳兜底；"数据年龄"由前端本地 `clock` 推算，不受影响 |
| 19 | **PERF-03 列缓存 1.5s** | 若有**外部程序**直接改地形库，最多 1.5s 内读到旧列 | 手工改库后 bot 判断该格仍"实心"（正常游戏内写入路径会精确失效，不会中招） | 改库后等 1.5s 或重启 agent |
| 20 | **PERF-08 500ms 合并窗口** | 硬杀（SIGKILL/断电）最多丢 500ms 记忆 | 崩溃后 `memory.json` 缺最后一句 | 正常退出走 `flushMemoryNow()` 同步写；要求更严可把窗口调小 |
| 21 | **CORE-08 回合串行 + 内部回合丢弃** | 内部提示撞忙时被跳过；外部消息排队 | bot 死了但没触发"你死了"的对话/日志（内部回合被丢）；玩家消息延迟（排队） | 见 `fix-verify.md` §8-R2：建议死亡提示改排队（下一轮 1 行级） |
| 22 | **CORE-07 幂等闩** | 任务收场只做一次 | 任务已结束但 bot 不收场/不退出（`history` 写失败会让 `applyTaskEnd` 被跳过） | 见 `fix-verify.md` §8-R1：把闩置位后移 |
| 23 | **CORE-12 auto 探测失败必须拒绝** | 以前"静默继续连"，现在**明确报错** | 连服报可读错误「探测不到版本 ⇒ 必须拒绝」 | 在 `settings` 里显式写 `minecraft_version`（用户的版本号就是答案） |
| 24 | **CORE-05 重注册超限 `cleanKill`** | 重注册连续失败会让 bot **主动下线**交给父进程重拉（以前假在线） | bot 掉线后自动重启（日志「Re-register 重试 N 次仍失败…交给父进程重拉」） | 这是修"假在线"的预期；频繁发生要查 MindServer 侧 |
| 25 | **WEB-02 连点锁提前置位** | 同动作连点只发一次，失败可立即重试、成功锁 3s | 快速点两次"启动"第二次无反应（3s 内） | 预期。要重试等 3s 或用"重试"入口（复用同一 `requestId`） |
| 26 | **WEB-05 板刷新防抖 500ms** | 板变更后最多 0.5s 才刷新 | 改板后界面数字略微延迟 | 预期（防抖换掉风暴） |
| 27 | **WEB-07 事件上限 1000** | 更早的事件被裁掉 | 事件列表只保留最新 1000 条，界面有"已裁剪"提示 | 预期；要全量查库/日志 |
| 28 | **WEB-01 normalize 兜底** | 缺字段不再白屏，而是显示**默认值/占位** | 面板出现「（未命名条目#1）」「未知群系」等占位文案 | 说明服务端少字段（去查服务端），但页面不再消失 |
| 29 | **CORE-04 env 类型化** | 非法 env 值不再"静默变成怪值"，而是**保持默认并告警** | `MAX_MESSAGES=abc` 时上限没变（旧的会变成 NaN/失效） | 预期；按告警改成合法值 |
| 30 | **SEC-10 overrides 钉 4.39.0** | 若某个插件**真的**需要 mineflayer 2.x，会在运行时失败（而不是装两份） | 某插件加载报 `mineflayer` API 不存在 | 低概率；查该插件是否只支持老版本，必要时单独评估（不要轻易放宽 overrides） |
| 31 | **WEB-19 焦点陷阱** | 弹窗打开后 Tab 被限制在弹窗内 | 打不开背景页面的 Tab 焦点 | 预期（可访问性）；Esc 关闭后焦点会归还 |
| 32 | **OPS-04 `restart: unless-stopped`** | 容器崩溃会**自动重启** | `docker ps` 看到容器反复重启（RestartCount 涨） | 查容器日志（反复重启说明启动就崩，别让它无限重试） |

---

## 4. 需要你在自己机器上做的动作（agent 按禁令不能代做）

> 前置：以下命令都在仓库根 `E:\我的世界ai` 下执行；PowerShell 建议 `-NoProfile -ExecutionPolicy Bypass`。**本轮的 79 项修复是"代码已就位"，下面这些是"让它在你的机器上按你的意愿生效"。**
>
> ★ **r13 口径（重要）**：本节**没有任何一项是启动前必须做的**。面板现在零门禁、零检查，双击就起。
> §4.1（ACL）与 §4.2（RCON 口令）是**可选加固**；§4.3/§4.5 只在你**改了对应配置/源码**时才需要；
> §4.4 只是跑烟测/容器前的一次性确认。

### 4.1 收紧 ACL（SEC-01 / SEC-03 / OPS-07 / OPS-09）—— **可选加固（不跑不影响使用）**

> **r13 更正**：这里原来是「**必做**，且要跑两次」。现在**不是必做**——启动路径上没有任何 ACL 检查，
> 跑不跑都不影响面板启动、也不影响任何功能。要不要跑由你决定，**先读下面的"代价"再决定**。

```powershell
# ① 先体检（只读，不改任何 ACL）：看清单与判据，确认它要点名的是你想要的范围
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\harden-credentials-acl.ps1

# ② 真的收口（目录去写保读 + config\*.json/.yml/.yaml + 凭据文件 + 重建的 token）
#    —— 这一步会改你机器上的真实 ACL，看清楚 ① 的清单再跑
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\harden-credentials-acl.ps1 -Apply

# ③ 复验（应 exit 0）。注意：这是**只读体检自己的判据**，与面板启动无关（面板不跑它）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\harden-credentials-acl.ps1
```

**代价（读清楚再决定，四条都是真的）**：

1. **会收掉未登记主体**：本机 ACL 里存在 `S-1-4-48068235-1068318981` 这类**解析不出账户名**的 SID
   （沙箱/工具链注入的主体）与 `-536805376` / `-1610612736` / `268435456` 这类**数字权限** ACE。
   `-Apply` 会把这些一并收掉 —— 既可能是"正好该收"，也可能是**当前这些工具能读写这些目录的前提**。
   建议在**正常交互式会话**（非沙箱环境）里执行，并在执行前后各跑一次只读体检做对比。
2. **只收紧本仓库属局部修补**：仓库父目录（如 `E:\`）的继承规则仍会给新文件同样的权限。
   要根治得在 `E:\`（或更上层）做，那是改整台机器的策略，不在本仓库范围内。
3. **可能影响其它工具账户**（备份同步、编辑器、其它 agent 会话）：表现为"某个程序突然存不进 `config/`"。
4. **不是"一次就永久"（OPS-07）**：新增目录 / 新配置 / 每次重建的 `.mindserver-token` 都可能有新的 ACE。
   （`start-panel.ps1` 每次启动会静默重收紧**它自己刚写的 token**，这部分不用你管。）

- **在哪跑**：在你**平时运行 bot 的那个 Windows 账户**下（icacls 只动 DACL，不需要管理员）。
- **可选纵深**：`-DenyPluginsWrite` 给 `server\plugins` 再加"拒绝写/删"（**默认不要开**：Deny 优先级最高，开了你自己也投不进 jar，要 `takeown` 才能救回来 —— 只在"插件集已定稿"时用）。
- **失败时**：只有回滚能救回来，且必须两步都做（脚本已封装）：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\harden-credentials-acl.ps1 -Rollback
  ```
- **只看最要紧的那一个目录**（不想全量时）：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\harden-credentials-acl.ps1 -Scope plugins          # 只看
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\harden-credentials-acl.ps1 -Scope plugins -Apply    # 只收紧
  ```

### 4.2 轮换 RCON 口令（SEC-05）—— **可选，建议但非必须**

> **r13 口径**：不轮换也能用、也不会因此被"阻断"（`-Verify` 只打印实测长度，`<16` 才告警）。
> 而且当前 `server-ip=127.0.0.1` ⇒ RCON 只监听回环，**局域网本来就爆破不到**。
> 这一项的意义是"纵深"：万一将来有人把 bind 改回 `all`，口令长度是最后一道。

```powershell
# ① 先看现在到底多少位（只读，不打印口令本身）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\deny-rcon-25575-in.ps1 -Verify

# ② 真要换：手动编辑 server\server.properties 的 rcon.password 为 >=32 位随机串
#    （32 个十六进制字符 = 128 bit 熵，已经在"爆破不可行"档；报告写的 48 位是旧注释的谎报口径）
#    生成一个：
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"

# ③ 改完必须重启 Minecraft 服务端才生效，然后复验
```

- **前置**：服务端需重启（口令是启动时读的）。
- **诚实说明**：审计报告原先要求"≥48 位 ⇒ exit 5"的硬断言**没有**实现（理由见 §2.2①）。当前是"每次打印实测长度、<16 才告警"，不阻断。

### 4.3 让配置生效：应用网络绑定 + 重启服务端与面板（SEC-02 / OPS-04）

```powershell
# ① 把 config\network.json 的 bind=localhost 真正落到 server.properties（会先备份 server.properties）
node mindcraft\tools\server-net.mjs apply      # 想先看差异：node mindcraft\tools\server-net.mjs show
node mindcraft\tools\server-net.mjs show       # 回读确认 server-ip 是 127.0.0.1

# ② 或者：跑 provision 的第 4 步（它会调上面这条并回读校验）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\provision.ps1        # 想先看计划：加 -DryRun

# ③ 重启 Minecraft 服务端（server-ip 是启动时读的，不重启不生效）
#    方式一（只起服务端）：在 server\ 下手动启动，或
#    方式二（一键全起：服务端 + Mindcraft + 面板）：
文件\start.bat

# ④ 重启面板（让 web 产物与新配置一起生效）
停止面板.bat
启动面板.bat
```

- **前置**：① 先做（否则重启后仍是旧绑定）；服务端必须重启，否则 `server-ip` 不生效。
- **实测现状（t14 只读核对，2026-11-15）**：本机现在跑 `node mindcraft\tools\server-net.mjs show` 已输出
  `[main] bind=localhost … 目标: server-ip=127.0.0.1 … 实际: server-ip=127.0.0.1 … ✓ 已一致`（`[test]` 同）。
  ⇒ **`apply` 在本机是幂等确认**，不是首次落地；但**服务端仍要重启过**才保证运行时真的绑在回环（`bind` 是启动时读的）。
- **注意**：`文件\start.bat` 会一起起 MC 服务端（`java -jar server.jar nogui`）+ `mindcraft/main.js` + vite 开发面板（5173）。若你平时用别的流程起服，按你原来的方式重启即可。

### 4.4 确认 Minecraft 服务端是否在跑（跑烟测/容器前必须）

> 这是 OPS-01 的**残余提醒**：烟测脚本只挡"面板在跑（8080 被占）"，**挡不住**"MC 服务端在跑"。隔离后容器已不挂生产目录，风险已消除，但端口冲突依然会让你误判。

```powershell
# 25565 是否被监听（有输出 = 服务端在跑）
Get-NetTCPConnection -LocalPort 25565 -State Listen -ErrorAction SilentlyContinue

# 跑烟测前建议顺带确认 8080（面板）也没被占
Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue

# 容器挂载是否可写（OPS-20 预检；在 Linux 宿主上才有 uid 比对）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\docker-preflight.ps1
```

### 4.5 依赖安装与前端产物（SEC-10 / t17）

```powershell
# ① 依赖：本轮改了 mindcraft/package.json 的 overrides（SEC-10）
#    node_modules 当前已同步（npm ls mineflayer --all 只剩 4.39.0）。
#    换机器 / 重建环境时才需要：
cd mindcraft
npm install            # 或严格按 lock：npm ci

# ② 前端产物：本轮已重建（t17），web/dist 与 mindcraft/web-dist 已同步。
#    只有在你**又改了 web/src** 之后才需要：
cd ..\web
npm run build          # 先 npm run typecheck 也行
cd ..
node mindcraft\tools\sync_web_dist.mjs
```

- **前置**：① 需要网络或本地 npm 缓存；② `web/node_modules` 在位。
- **验证**：`cd mindcraft && npm ls mineflayer --all` 只应出现 4.39.0。

---

## 5. 变更清单（按文件，标注仓库）

> ⚠️ **提交时最关键的一条**：`mindcraft/` 是一个**独立的 git 仓**，而且根仓 `.gitignore:13` 有 `/mindcraft/`（**禁止嵌套纳入**，`git ls-files mindcraft` = 0）。
> ⇒ **根仓的 commit 里永远不会包含 `mindcraft/` 的任何改动**；必须 **`cd mindcraft` 单独提交**。漏掉这一步 = "代码改了但没进任何一次提交"。

### 5.1 根仓（`E:\我的世界ai`，独立 git）—— 45 改 + 4 新增代码文件

| 分组 | 文件 |
|---|---|
| 配置 | `config/network.json`、`server/server.properties.example` |
| 脚本（PS） | `scripts/backup-world.ps1`、`scripts/compose-smoke.ps1`、`scripts/deny-rcon-25575-in.ps1`、`scripts/docker-preflight.ps1`、`scripts/harden-credentials-acl.ps1`、`scripts/install-backup-task.ps1`、`scripts/lib/backup_config.ps1`、`scripts/provision.ps1`、`scripts/release.ps1`、`scripts/restore-drill.ps1`、`scripts/start-panel.ps1`、`scripts/stop-panel.ps1`、`scripts/verify-world-backup.ps1` —— 全部是**既有文件被修改**（`git status` 均为 `M`，无新增 PS 脚本） |
| 脚本（JS） | `scripts/compat-lock.mjs`、`scripts/compose-gate.mjs`、`scripts/tests/ops-regression.mjs` |
| 前端 | `web/src/App.vue`、`web/src/main.ts`、`web/src/api/ack-core.mjs`、`web/src/api/socket.ts`、`web/src/api/types.ts`、`web/src/components/ChatStream.vue`、`web/src/components/IdentityPanel.vue`、`web/src/components/InventoryGrid.vue`、`web/src/components/QuickCommands.vue`、`web/src/components/StatusCard.vue`、`web/src/components/TerrainCanvas.vue`、`web/src/components/world/EventsPanel.vue`、`web/src/components/world/FederationPanel.vue`、`web/src/components/world/StockPanel.vue`、`web/src/components/world/TeamPanel.vue`、`web/src/stores/agents.ts`、`web/src/stores/board.ts`、`web/src/stores/config.ts`、`web/src/stores/diag.ts`、`web/src/stores/terrain.ts`、`web/src/stores/vault.ts`、`web/src/stores/world.ts`、`web/src/views/DebugView.vue`、`web/src/views/SettingsView.vue`、`web/src/views/SetupView.vue`、`web/src/views/TerrainView.vue`、`web/src/views/VaultView.vue` |
| 前端（**新增**） | `web/src/api/render-loop.ts`、`web/src/components/ErrorBoundary.vue`、`web/src/components/world/EventTime.vue`、`web/src/stores/clock.ts` |
| 文档（**新增**目录） | `docs/audit-r11/`（该目录下共 **21** 个 md，全部未跟踪：**7** 份扫描/规格文档 `00-全局扫描报告.md`/`security.md`/`perf.md`/`core.md`/`web.md`/`ops.md`/`verify.md` + **13** 份修复与复核台账 `fix-acl.md`/`fix-net.md`/`fix-core-killchain.md`/`fix-core-rest.md`/`fix-probe-p0.md`/`fix-probe-rest.md`/`fix-terrain-perf.md`/`fix-web-p0.md`/`fix-web-rest.md`/`fix-compose-isolation.md`/`fix-compose-rest.md`/`fix-backup-ops.md`/`fix-verify.md` + 本总账 `fix-00-修复台账.md`） |

### 5.2 `mindcraft/` 子仓（`E:\我的世界ai\mindcraft`，**自带 `.git`，必须单独提交**）—— **31 改** + 1 新增 + 产物

> 计数变化：t14 时点为 30 改；**t18 返工又改了 `src/agent/modes.js`**（R7 第 8 处裸调用收口）⇒ 现为 **31 改**。以 `git status` 实测为准（§7.5）。

| 分组 | 文件 |
|---|---|
| 容器 | `docker-compose.yml`、`Dockerfile`（仅注释）、**新增** `docker-compose.smoke.yml` |
| 入口/依赖 | `main.js`、`package.json`、`package-lock.json` |
| 运行时（agent） | `src/agent/action_manager.js`、`src/agent/agent.js`、`src/agent/commands/index.js`、`src/agent/conversation.js`、`src/agent/history.js`、`src/agent/mindserver_proxy.js`、**`src/agent/modes.js`**（t18 返工新增改动：R7 第 8 处裸调用收口）、`src/agent/speak.js`、`src/agent/tasks/tasks.js`、`src/agent/library/board_client.js`、`src/agent/library/executor.js`、`src/agent/library/heartbeat_loop.js`、`src/agent/library/outcome.js`、`src/agent/library/path_3d.js`、`src/agent/library/query_safe.js`、`src/agent/library/terrain3d.js`、`src/agent/library/terrain_view.js` |
| 控制面 | `src/mindcraft/auth_gate.js`、`src/mindcraft/mcserver.js`、`src/mindcraft/mindcraft.js`、`src/mindcraft/mindserver.js`、`src/models/prompter.js`、`src/utils/env_flags.js` |
| 用例 | `tools/agent_failed_reply_unit.mjs`、`tools/bot007_010_history_unit.mjs`、`tools/runtime_survival_unit.mjs` |
| 产物 | `web-dist/`（15 删 / 15 增 / 2 改，含 `MANIFEST.json` 与 `index.html`）—— t17 重建，**不要手工编辑** |

### 5.3 提交注意事项

1. **两个仓分别提交**：根仓一次、`mindcraft/` 一次。根仓 `git status` 里**看不到** `mindcraft/` 的 30 个改动（`.gitignore` 有意排除），别以为"已经包含"。
2. **不要把 `docs/audit-r11/` 与 `web-dist/` 混进"代码修复"提交**：前者是审计/台账文档（19 个文件全新增），后者是构建产物（t17 重建，15 删 15 增）。建议分 3 个 commit：`docs(audit-r11)` / `fix(r11)` / `chore(web-dist)`。
3. **`server/server.properties` 未被改动**（生产文件，全程零写入）——本轮只改了 `.example`。你在 §4.2 轮换口令时才会动它，那是你自己的运行期变更。
4. **`config/network.json` 是"真源"**：`bind: "localhost"` 的改动属**用户拍板的方案 A**，提交后请不要再改回 `all`（文件内已写明理由与代价）。
5. **未提交前先跑一遍**：`node scripts/tests/ops-regression.mjs`（195/0）、`node scripts/compose-gate.mjs`（PASS）、`cd mindcraft && node tools/unit_all.mjs`（165/165）—— 本轮已全部通过。

---

## 6. 口径声明

- 本文件的**每一条状态、行号、残余项**都来自 `docs/audit-r11/fix-verify.md`（t13 的独立复核：逐条打开 `file:line` + 跑测试反证）；施工细节与取舍来自 12 份 `fix-*.md` 台账。**本文件不新增任何未经验证的结论。**
- t13 复核时点：2026-11-15 20:03–20:25；此后到本文件生成之间**没有新的代码改动**（工作树文件数与内容一致）。
- 统计口径：79 = 82 个原始 ID − 3 组同根因合并（`PERF-03→PERF-02`、`PERF-06→WEB-08`、`OPS-08→SEC-03`）。所以下表行数 79、覆盖 ID 82。
- 本轮**未** `git commit` / `push`；**未** 跑 `-Apply` / backup / provision / release / restore-drill / compose-smoke / install-backup-task；**未** 写任何生产存档。

*产出：`docs/audit-r11/fix-00-修复台账.md`（t14）。*

---

# 7. 返工收口（t21，2026-11-15 20:35–20:50）

> **背景**：§3 与 `fix-verify.md` §8 里我审出的 9 条新风险，captain 派了三单返工（t18 R1、t19 CORE-11、t20 start-panel/OPS-19），另有一单 t22 修了我在 §3#12 标的 OPS-10×OPS-17 交互。
> **本节做的是增量收口**：用 t13 同一套标准（打开代码看，不信台账文字）逐单复核，然后把状态与风险清单更新到当前。
> **只读源码，唯一写入是本文件**；未跑 `-Apply`/backup/provision/release/compose-smoke/restore-drill；未 commit。

## 7.0 一句话结论 + 状态变化

**三单全部真落地，无一条"仍未闭合"。** 总账从 **77 已修 / 2 部分修 / 0 未修 / 0 无法验证** 变为 **78 / 1 / 0 / 0**（唯一剩余部分修 = SEC-05，与返工无关）。

| 项 | 返工前（t14） | 返工后（当前） | 依据 |
|---|---|---|---|
| **R1** CORE-07 闩置位过早（判死未收场） | 待修（风险清单 R1，低） | **已修** → 从风险清单移入已修 | §7.1 |
| **CORE-11** 面板 `present` 恒 true / 缺 `type`·`startedAt` | **部分修** | **已修** | §7.2 |
| **R7** start-panel EAP=Continue + 6 处裸 `Read-Host` | 待修（风险清单 R7，中低） | **已修** | §7.3 |
| **R7 顺带** `modes.js` 第 8 处裸 async | 已修但留残余 | **残余已闭合**（全仓无裸调） | §7.4 |
| **R2** CORE-08 内部回合丢拍 | 待修（建议改排队） | **已知取舍**（captain 裁定不改；验证丢弃有日志） | §7.6 |
| **OPS-10 × OPS-17** 轮转致冒烟假失败（§3#12） | 代码层推论，待修 | **已修**（t22，判据与轮转无关） | §7.7 |
| 四条状态 | 77 / 2 / 0 / 0 | **78 / 1 / 0 / 0** | — |

## 7.1 R1（t18）：CORE-07 幂等闩 —— **已修，且任务点名的两条都做到**

**任务特别要求的两半**（缺任一条不算修好）：

| 要求 | 代码事实 | 判定 |
|---|---|---|
| ① **`history.save` 抛错时 `applyTaskEnd` 仍执行** | `agent.js:1632-1637` 记忆写入被**独立的** `try { await history.add(...); await history.save() } catch { console.warn('收场时写记忆失败（已兜住，收场照常进行）') }` 包住 —— 抛错只 warn，**继续往下走**；`applyTaskEnd` 在 `:1641`（try 块内、记忆之后），照常执行 | ✅ 做到 |
| ② **并发只收场一次**（加闩后可能引入的新问题） | `:1606 if (this._taskEndApplied) return;` 完成闸；`:1607 if (this._taskEndApplying) return;` **进入闸**；`:1619 _taskEndApplying = true` 位于**第一个 await 之前**的同步段 ⇒ 第二个调用只能在这之后的 await 点重入，必然看到 `true` 而让位（只记一次 warn，`:1609-1612`）；`:1650-1653 finally` 无条件复位 | ✅ 做到 |

**其余三处也对**：
- `:1645 _taskEndApplied = true` **在 `applyTaskEnd` 返回之后**（不再是之前）⇒ 抛错时不会被误标"已收场"（`:1646-1649` catch 里明确"不置位 + 下一次心跳会重试"，并打 `console.error` 吵出来）。
- 「重试不会重放 `killAll`」的论证成立：`applyTaskEnd` 是**同步函数**（`task_end_policy.js:91`，无 async/await），其内部 `killAll`/`cleanKill` 各自 `try/catch` 自兜（`:96-98`、`:103-109`），`onAction` 钩子也自兜（`:112`）⇒ 它内部不会抛；故本方法 try 内可抛点（副作用/记忆）都在它**之前**。
- `start()` 初始化三个状态位（`:293-295`）；`isDone()` 在 `:1616`（进入闸**之前**），它抛错时 `_taskEndApplying` 尚未置位，不存在"闸卡死"。

**结论**：R1 **已修**。`_taskEndApplied=true` 现在只在"收场真的做完"之后置位，原缺陷（判死未收场）消失；并发双跑由进入闸挡住。

## 7.2 CORE-11（t19）：`present` 三态 —— **已修，三态实测语义正确**

代码：`mindserver_proxy.js:409 _taskStateOf(agent)`，回调 `:339` 改为 `task: this._taskStateOf(agent)`（**判据只此一处**）。

| 状态 | 判据（源码） | 期望 | 实测（`core11_task_state_probe.mjs`） |
|---|---|---|---|
| **无 task**（`agent.task` 不存在） | `data = task?.data ?? null` → `present = !!data` = `false` | `present:false` | ✅ `false`；`name/type/startedAt` 全 `null` |
| **有 task 但 `data` 为 null**（`Task` 已建、未接单） | 同上 → `false` | `present:false` | ✅ `false`；**且 `name` 为 `null`**（不再把上一单残留的 `task_id` 当"当前任务"） |
| **有 task 且有 `data`** | 同上 → `true` | `present:true` | ✅ `true`；`name = task_id`、`type = data.type ?? task.task_type`、`startedAt = taskStartTime`（非有限数则 `null`，**不用 `Date.now()` 伪造**） |

探针原文：`16/16 个用例通过`（含 `⑥b get-task-state 回调里走同一个 helper（没有第二套判据）`、源码级"`present` 赋值仅 1 处"断言）。

**结论**：CORE-11 **由部分修升为已修**；报告要求的 `present: !!agent.task?.data` 与 `type`/`startedAt` 都已做，且三态边界（含 task_id 残留）也处理了。

## 7.3 R7（t20）：start-panel 的 EAP 与 `Read-Host` —— **已修**

| 检查 | 结果 |
|---|---|
| `$ErrorActionPreference` | `scripts/start-panel.ps1:38` = **`'Stop'`**（`git diff` 确认由 `'Continue'` 改来） |
| 唯一封装 | `:46-68 Wait-EnterIfInteractive`，**三条判据**：`$dryRun` / `[Console]::IsInputRedirected` / `-not [Environment]::UserInteractive` + `catch` 兜底；跳过时都打一行 `[跳过等待] …不阻塞：<原提示>`（**不静默**） |
| 裸 `Read-Host` 是否清零 | `grep -n Read-Host scripts/start-panel.ps1` 只有 **3 条命中**：`:42`/`:43` 是注释、`:66` 是封装体内的唯一实现 ⇒ **无裸调用** |
| 调用点 | **7 处**全部走封装（`:85` logs 目录失败、`:594` 找不到 npm CLI、`:605` npm ci 失败、`:612` 无 package-lock、`:646` bot 没进游戏、`:718` 拿不到 token、`:737` 启动完成）—— t20 报"6 处"，实际替换了 **7 处**（`:85` 是 extra），比报告更全 |
| EAP=Stop 的容错点 | 逐处显式标了 `-ErrorAction SilentlyContinue`（`:157` Show-Tail、`:202` Wait-ServerReady 读日志、`:231` 遍历 .tools），未全局放宽 |
| 门禁未被削弱（**t20 时点**） | ACL 门禁与 RCON 门禁代码未动（`ops-regression 195/0` 里含 `R7-1` 门禁与逃生门行为断言）。★ **r12/r13 后这两道门禁都已被删除/降级**，本条只作 t20 当时的记录，不是现状 |

**结论**：R7 **已修**。`UserInteractive=True` 的"交互式真阻塞"分支无法在本会话伪造（喂 stdin 即 redirect）——这是 t20 已声明的诚实边界，非缺陷。

## 7.4 R7 顺带项：`modes.js` 第 8 处裸 async —— **残余已闭合**

- `modes.js:594` 现为 `const turn = agent.handleMessage(...)` + `if (turn?.catch) void turn.catch(e => console.warn('[mode] 中断提示回合失败（mode=…）'))`，外层再 `try/catch` 接同步抛。
- **独立反证**（我自己跑的，不引用他人结论）：`grep -rn "handleMessage(" mindcraft/src` 去掉 `await`/`guardTurn`/`_safeTurn`/`.catch`/注释后仅剩 6 条，逐条看：5 条是**注释**（`agent.js:893/1406`、`conversation.js:37`、`permissions.js:159`、`self_prompter.js:114`），1 条是 `modes.js:594` 那处**已被变量接住并 `.catch`**。
- ⇒ **全仓已无裸调 `handleMessage`**；§2.5 的 CORE-02 残余随之闭合。

## 7.5 全量证据（本轮重跑，注意 CWD）

> ⚠️ `unit_all.mjs` **必须在 `mindcraft/` 下跑**（其内部用相对路径找 `tools/*_unit.mjs`，从仓库根跑会全 ENOENT）。以下每条都在**正确目录**执行。

| # | 命令（CWD） | 原样结果 |
|---|---|---|
| 1 | `cd mindcraft && node tools/unit_all.mjs` | `165/165 个脚本通过，5 个跳过`（0 FAIL；跳过项为需真机数据/测试服） |
| 2 | `cd . && node scripts/tests/ops-regression.mjs` | `ALL PASS: 195 passed, 0 failed` |
| 3 | `cd . && node scripts/tests/acl-regression.mjs` | `ALL PASS: 27 passed, 0 failed, 1 skipped`（运行时产物：干净仓库不该有，不计红） |
| 4 | `cd . && node scripts/tests/compat-lock-unit.mjs` | `PASS  11 项全部通过：锁的通过/拦下口径都可复现` |
| 5 | `cd . && node scripts/compose-gate.mjs` | `PASS  compose 可解析，每个 service 的 environment 至多一处（mindcraft 必须恰好一处）、mindcraft 变量完整（SETTINGS_JSON, MIND_SERVER_HOST, MINDSERVER_TOKEN, MC_WORLD_DIR）` |
| 6 | `cd web && npm run typecheck` | 无诊断输出（`vue-tsc --noEmit` 干净） |
| 7 | `cd . && node tmp/r11_r1_taskend_unit.mjs`（t18 新增用例，**在仓库根 `tmp/`**，非 `mindcraft/tmp/`） | `ALL PASS  pass=31 fail=0`；含 `④b 没有 task.data 时什么都不做`、`⑤ 真 Task 的 applyEndSideEffects 幂等`、`⑥ 内部回合撞忙仍返回 false`、`⑥ 丢弃**不是静默的**：有一行 warn 且带场景标签与 source`、`⑦ modes.js 的中断提示回合被 try/catch + .catch 接住`、`⑦ 三个文件里没有其它"裸调 handleMessage"` |
| 8 | `cd mindcraft && node tmp/core11_task_state_probe.mjs`（t19 新增，**在 `mindcraft/tmp/`**） | `16/16 个用例通过` |
| 9 | `cd mindcraft && npx eslint src/agent/agent.js src/agent/modes.js src/agent/mindserver_proxy.js` | 无输出（rc=0） |
| 10 | `cd mindcraft && node --check src/agent/agent.js && node --check src/agent/modes.js && node --check src/agent/mindserver_proxy.js` | `node_check=OK` |
| 11 | `cd mindcraft && git status --porcelain \| grep -v web-dist` | **31 个 ` M`** + 1 个 `??`（`docker-compose.smoke.yml`）；`src/agent/modes.js` 在列（t14 时点不在） |
| 12 | `git check-ignore -v tmp/r11_r1_taskend_unit.mjs`（根）与 `mindcraft/tmp/core11_task_state_probe.mjs`（子仓） | 两者都命中各自 `.gitignore` 的 `tmp/` ⇒ **探针属临时夹具，不进提交、不算变更清单** |

## 7.6 残余风险清单更新

| 原编号（`fix-verify.md` §8） | 原判 | **现在** | 依据/处置 |
|---|---|---|---|
| **R1** CORE-07 闩置位过早 | 低，建议置位后移 | **已修，移出风险清单** | §7.1 |
| **R2** CORE-08 内部回合撞忙丢拍 | 中低，建议死亡提示改排队 | **已知取舍（captain 裁定不改）** | 见下方说明 |
| **R7** start-panel EAP/Read-Host | 中低，"非交互仍可能挂死" | **已修，移出风险清单** | §7.3 |
| **R7 附带（modes.js 第 8 处）** | 低，靠进程网兜住 | **已修** | §7.4 |
| R3 CORE-08 串行链重入死锁面 | 低，当前无自等 | **保持**（未变） | 现 `modes.js` 也走 `.catch` 而非 await，自等面未增加 |
| R4 PERF-15 指纹跳过的可观测量 | 低 | **保持**（未变） | — |
| R5 PERF-08 500ms 合并窗口丢记忆面 | 低 | **保持**（未变） | — |
| R6 SEC-04 的 CLI 语义变更 | 低 | **保持**（未变；仓内无调用方） | — |
| R8 CORE-02 第 8 处 | 低 | **已修**（并入 R7 附带项） | §7.4 |
| R9 CORE-11 面板语义 | 低 | **已修** | §7.2 |
| （新增于 t14 §3#12）OPS-10×OPS-17 | 代码层推论，待修 | **已修（t22）** | §7.7 |

**关于 R2 —— 为什么现在写作"已知取舍"而不是"待修"**：

1. **captain 已裁定不改**（不排队）。理由与代码注释一致：把内部回合排进串行队列会让"死亡提示/初始化提示"在积压后**延迟数秒**才播报（那时可能已重生、已重新干活），语义比"丢一拍"更差；而"玩家消息不丢"是由串行队列保证的（`:865-870`）。
2. **我验证了"丢弃确有日志"**（这是当初我提的硬要求）：`agent.js:861-867` 丢弃分支打一行 warn，内容含
   - **场景标签**：`来源=self-prompt 目标循环 | 内部提醒 | 内部回合`（由 `opts.selfPrompt` 推导）
   - **来源对象**：`source=${String(source).slice(0,40)}`
   - **明写这是取舍**：`—— 已知取舍：丢一拍优于排队延迟播报；玩家消息不受影响（走串行队列）`
3. ⇒ 可观测性达标（真出问题能查"哪条内部提醒被跳过"），故按**已知取舍**记录，不再列为待修项。

## 7.7 OPS-10 × OPS-17（t22）：我在 §3#12 标的交互 —— **已修**

- 原推论：冒烟以"行数变多"为主判据，而 OPS-17 轮转会把主文件 Move 成 `.1`、行数从 0 重算 ⇒ 轮转落在窗口内就必然"不增长" ⇒ 真实成功被判"任务没启动"。
- 现代码（`scripts/install-backup-task.ps1`）：新增 `Get-BackupLogEvidence`（`:77`，取 exists/行数/全文/`LastWriteTicks`/`CreationTicks`/`.1` 存在与 `RotatedTicks`，永不抛错）与 `Test-BackupLogAdvanced`（`:119`，5 条证据任一命中即"被写过"）；轮询改为 `:204` 用证据判据、`:218` 提前退出同样改用；收尾 `:233 if (-not $advanced)`；成功文案 `:254` 带 `$advancedWhy`（事后能看出按哪条证据判的）。
- **核查方式**：读代码确认判据确实不再依赖"单一行数比较"，且 `CreationTicks`/`RotatedTicks` 覆盖轮转场景。t22 另附 4 场景 + 3 边界 + 5 模式的自测输出（我未复跑其夹具，仅读实现与 `ops-regression 195/0`）。

## 7.8 仍未闭合项：**无**

三单（t18/t19/t20）逐条核对全部落地，t22 亦已落地。**没有需要 captain 再派的项。**

唯一"仍开着"的是 **SEC-05 的部分修**（与本次返工无关，原因见 §2.2①）：`-Verify` 的 `exit 5` 断言未加（会破坏 0/1/2/3/4 退出码契约，需"新增第 5 码 + 同步改 start-panel 分类"一次改两处，且要先定 ≥48 还是 ≥32 的口径）。**captain 若决定做，需要先拍板口径**。

## 7.9 变更清单增量（相对 §5）

| 仓库 | 增量 |
|---|---|
| `mindcraft/` 子仓 | **+ `src/agent/modes.js`**（t18 R7）→ 子仓从 **30 改** 变 **31 改**；`src/agent/agent.js`、`src/agent/mindserver_proxy.js` 的文件名不变（内容变化，已在原清单内） |
| 根仓 | 无新增文件（`scripts/start-panel.ps1` 已在原清单内；t22 的 `scripts/install-backup-task.ps1` 同样已在清单内） |
| 临时夹具 | `tmp/r11_r1_taskend_unit.mjs`（根）、`mindcraft/tmp/core11_task_state_probe.mjs` —— **均在 gitignored 的 `tmp/`**，不进提交 |

> 提交提醒不变（§5.3）：**根仓 commit 不含 `mindcraft/`（`.gitignore` 有 `/mindcraft/`），必须 `cd mindcraft` 单独提交**。

---

*§7 产出：`docs/audit-r11/fix-00-修复台账.md`（t21 返工收口，只读复核 + 唯一写入本文件）。*

---

# 8. r12 增补（t27，2026-11-16）—— 给用户看的一页

> 这一节回答三个问题：**这轮又修了什么？验证到了什么程度？还剩什么、为什么不做？**
> 详细复核过程见 `fix-verify.md` §12（r12 复核），本节只给结论与你要做的事。

## 8.0 一句话

**r12 没有改变 79 项的"修没修"计数（仍是 78 已修 / 1 部分修 / 0 未修 / 0 无法验证），但它把其中一大半从"代码在、没跑过"变成了"真跑过、有证据"。** 另外顺手修了 3 个 r12 期间新发现的问题（plan3D 无界阻塞、回合嵌套隐患、导航锁超时仍发锁），这 3 条**不在原 79 项里**。

| 维度 | r11 结束时 | **现在（r12 后）** |
|---|---|---|
| 79 项状态 | 78 / 1 / 0 / 0 | **78 / 1 / 0 / 0（不变）** |
| 其中"有真机证据"的条数 | 约 0 条（全部为静态核对 + 单测） | **6 类断言取得真机证据**（见 8.2） |
| 79 项之外新修的问题 | — | **3 条**（plan3D 预算 / 回合嵌套断言 + 玩家消息立即落盘 / 导航锁） |
| 你还需要亲手做的事 | 6 类 | **仍是 6 类，但没有一类是"必须"**（r13：ACL 收紧也降为可选，见 §9） |

## 8.1 本轮**修了什么**（79 项之外，3 条新发现）

| # | 问题 | 为什么算"新发现" | 修法 | 你可以感知到的变化 |
|---|---|---|---|---|
| **r12-1** | **plan3D 最坏 421ms 同步阻塞**（病态地形：65821 节点，全跑在 agent 主线程 ⇒ 心跳发不出 ⇒ 断线） | 报告里的 PERF-02/03 只覆盖了"球扫描/热路径"，没覆盖"单次规划本身的**无界**耗时" | 新增时间预算 `DEFAULT_PLAN_MAX_MS=200`：超预算**停止搜索**并按"预算用尽"返回。**未超预算时输出与改前逐字节一致**（对 `git HEAD` 旧实现验过 4 个用例） | 病态图从 **421ms → 201ms**；**正常行走（729 节点）完全不受影响**。代价：极复杂地形下 bot 可能**分段走**（每段 200ms 内算完，下一轮再规划） |
| **r12-2** | **回合内嵌套调用 `handleMessage` 会静默死锁**（外层等内层、内层排队等外层） | 报告没列出；是 CORE-08 串行化上线后的**潜在**新风险 | 用 `AsyncLocalStorage` 精确识别"是不是本回合内部发起的"，命中就 `console.error` 一条**带修复指引**的日志；**生产不抛、行为不变**（严格模式 `AGENT_STRICT_TURN=1` 才抛） | 正常使用**完全无感**；真出此类 bug 时日志里能一眼看到"回合内禁止 await handleMessage" |
| **r12-3** | **`acquireNav` 超时后仍会发放锁**（有界等待契约被打破；只在"持有者恰好释放"的瞬间偶现） | 报告没列出；是 t28 在做别的事时**撞出来**的 | 把"可重入 / 首次尝试 / 等过一轮"三种情形分开判，超时判断移到发放之前（`nav_core.js` 只动 `acquireNav`，轮询间隔与总超时一字未改） | 生产 `goTo` 传 ≥1000ms，正常路径时长不变；唯一收紧是**真超时**时如实返回 `null`（以前偶尔会硬塞一把锁） |

**另外附带修掉的两处小问题**：① 队伍抓到的门禁假红（`test_codes` 把**注释里**提到的 `fail('BUDGET')` 当成真调用）—— 已加状态机剥注释；② `skills.js` 的 `!plan` 路线预览也补上了「预算用尽」分支（否则会把它误报成"这一段走不通"）。

## 8.2 本轮**验证到了什么**（把"没跑过"变成"真跑过"）

> 下面是 r12 真机跑出来的、之前只有静态证据的 6 类。每条都写明**限什么范围**。

| 之前"没证据"的断言 | **现在的证据** | 边界（别过度解读） |
|---|---|---|
| **OPS-01 烟测不碰生产存档** | 烟测**真跑成功**（exit=0，8 阶段全 PASS）。两条硬证据：① `docker inspect .Mounts` 只有 5 条、**无任何生产路径**；② 容器内 uid 1000 往 `/app/{bots,world}` 写 marker，**生产目录 marker 计数 0**。我另核：生产 `bots/_board/board.sqlite` **主文件 mtime 仍是 2026-11-06**（没被写） | Windows 上已足够。Linux 宿主另说（见下条） |
| **OPS-03/20 容器 uid 1000 能写 bind mount** | 容器内 `uid=1000(node)` 写副本成功；viaproxy 侧 `User=1000:1000`、`ReadonlyRootfs=true`、`/app` 被 `Read-only file system` 拒绝、只有 `/app/run` 可写 | 🟡 **只证明 Windows/9p**。Docker Desktop 会映射属主，**不能推出 Linux 原生可行** —— 那要靠 `docker-preflight.ps1` 在 Linux + PowerShell Core 下的属主 uid 比对（脚本已有该分支）+ `chown -R 1000:1000` |
| **OPS-04 日志轮转真的封顶** | 实写约 12MB → 真切成三卷：`-json.log 3.4MB` + `.1 10,000,194B` + `.2 10,000,042B`；运行态 `{"Type":"json-file","max-file":"3","max-size":"10m"}` | ✅ 已取得证据（10m 封顶 + 3 卷实证） |
| **SEC-02 绑回环真的生效** | 真起面板时监听 **`TCP 127.0.0.1:8080 LISTENING`（不是 0.0.0.0）** | 🟡 只证明"服务只监听回环"。**"同网段另一台机器真的连不上 25565/25575"仍需第二台机器主动探测** |
| ~~**SEC-03/OPS-08 ACL 门禁 fail-closed**~~ → **r13：该门禁已删除，本行只作历史** | `-DryRun` → **EXIT=1**，体检 exit 3 被翻译成「server\plugins 可写=投 jar 即执行」+ 4 条修法 + 「拒绝启动」，`[0/4]~[4/4]` **零命中**（一个启动阶段都没进）；加 `-AllowUnprotectedAcl` 才放行（EXIT=0，且 DryRun 零副作用：8080 仍空、node PID 集合与基线逐字相同） | ✅ 当时证明了**"门禁行为"**确实生效。**但这段代码在 r13 已整段删除** —— 现在同一台机器条件不变，`-DryRun` **exit 0** 并跑完 `[0/4]`→`[4/4]`（`fix-verify.md` §13.4）。本行保留，是为了让"当时为什么那样做、后来为什么删"可追溯 |
| **面板服务的是"被校验过的产物"** | 首页引用 `assets/index-BM0GJk5J.css` + `assets/index-Dmm8aOHf.js` → 与 `MANIFEST.entryAssets` **逐字一致**；我另核：**17 个清单文件 sha256 全部相符**（0 mismatch）、磁盘 CSS = **14558 B** = 服务端返回的字节数、`web_dist_manifest --verify-only` **10/10**（含"源码指纹与当前 web/src 一致"= `sha256:6e327cc4…`，47 输入） | ✅ **"200 状态码"本身什么都不能证明**；能证明的是上面这条链 |

**另外还证明了**：面板启动/停止全链路可用（含 bot 真的进游戏、`deepseek joined the game`）、停止后 8080/25565/25575 全无 LISTENING 且无孤儿进程、viaproxy 加固字段运行期全部生效（`CapDrop=[ALL]`、`no-new-privileges`、`Mem=768m`、`OOMKilled=false`、"ViaProxy started successfully!"）。

## 8.3 状态为什么**没变**（78 / 1 / 0 / 0）

- t23/t24 是**给已有"已修"项补证据**，不改变"修没修"。
- t25/t26/t28/t29 修的是**79 项之外**的问题（`nav_core`/`acquireNav` 在原报告里 **0 命中**；plan3D 的单次无界耗时不在 PERF-02/03 的范围内）。
- 唯一的部分修仍是 **SEC-05**（`-Verify` 的 `exit 5` 断言没加），与 r12 无关。

⇒ 所以台账口径不变，但**证据等级提升**。这也是为什么 §8.2 那张表比"78/1/0/0"更重要。

## 8.4 还剩什么 —— 「明确不做」清单（连同理由）

> 这一节是**给你决策用的**。每条都写清"为什么不做"和"如果你要做，代价是什么"。

| # | 剩余项 | 为什么**现在不做** | 谁做 / 前置条件 | 如果你坚持要做，代价 |
|---|---|---|---|---|
| 1 | **跑 `-Apply` 收口 ACL**（SEC-01/03/07/09 的落地动作） | **r13 更正：这项现在是"可选"，不是"必须"**。原理由"agent 不能替你做"仍然成立（改的是你机器上的真实 ACL，做错了要靠 `-Rollback` 两步才救得回来）；但**"不跑会被门禁挡住"这个后果已经不存在了** —— 门禁在 r12 就从启动路径删掉了 | **你亲手（可选）**。命令见 §4.1 三连（体检 → `-Apply` → 复验）；只想收最要紧的一个目录就用 `-Scope plugins` | **不做 = 什么都不发生**：面板照起、功能照用（现在与 r12 之前完全不同）。做的代价见 §4.1 的"代价"四条（会收掉未登记 SID、只收紧本仓库属局部修补、可能影响其它工具账户） |
| 2 | **PERF-01 改二进制传输（ArrayBuffer 替代 base64）** | 会动**面板侧解码契约**（`web/src/stores/terrain.ts` 与 `mindserver_proxy` 的 `get-terrain` 报文形状），属跨仓契约改动；而内存放大的**主项（全表装载 3–4×）已在 r11 修掉**，剩下的只是 base64 的 1.33× 与一次整串拷贝 | 下轮由 `mindserver_proxy.js` + `web/src` 两侧同改（**必须同一批**，否则面板白屏） | 收益约 25% 峰值内存；风险是面板临时不可用。**性价比低** |
| 3 | **PERF-11 备份并行压缩 / 换 tar 分卷** | 会动**备份包 zip 布局契约**（`lib/zip_layout.ps1` 被 backup/verify/restore-drill 三方共用）；而哈希重复计算已在 r11 改成"写 zip 那一趟算"，**主要 CPU 浪费已消除** | 下轮由 `scripts/` 备份写域单独设计（含 `restore-drill` 的 15 条断言同步） | 备份更快，但要重测三条恢复链路。**收益中等、风险中等** |
| 4 | **SEC-05 的 `-Verify exit 5`（口令长度断言）** | 会**破坏退出码契约**：本脚本 0/1/2/3/4 是四种"规则是否生效"的结论，调用方按它分类（★ r13：`start-panel` 的那道分类门禁已删除，但 **`deny-rcon` 自己的退出码契约仍被 `-Verify` 调用方和回归断言依赖**，理由照旧成立）；把"口令强弱"混进同一码会让调用方误判成"规则没装好" | **需你先拍板口径**：≥48 还是 ≥32？（实测现 32 hex = 128 bit 熵，爆破不可行）。定了口径后要"新增第 5 码 + 同步改所有按码分类的调用方"**一次改两处** | 不做 = 每次 `-Verify` 只打印"实测 N 个字符"，不阻断。**当前实现已能自证，只是不硬拦** |
| 5 | **R2「内部回合撞忙丢拍」改成排队** | **captain 已裁定不改**（这是取舍不是缺陷）：排队会让"死亡提示"在积压后**延迟数秒**才播报（那时可能已重生、已重新干活），语义比"丢一拍"更差；玩家消息**不丢**（走串行队列） | 不派。若将来要改，须先解决"延迟播报比丢拍更差"这个前提 | 改了一旦积压，死亡/初始化提示会明显滞后。**不建议改** |
| 6 | **Linux 原生宿主上的 uid 写入** | 本机是 Windows + Docker Desktop，**物理上无法证明**（9p 映射属主） | 有了 Linux 机器时跑 `scripts/docker-preflight.ps1`（PowerShell Core）即可自动给出结论 | 不是"不做"，是"本机做不了"。**换 Linux 部署前必须先跑一次 preflight** |
| 7 | **同网段不可达的主动探测（SEC-02）** | 需要**第二台机器** + 主动探测；本机只能证明"监听在回环" | 你在同网段的另一台机器上 `telnet <本机IP> 25565` 应**连不上** | 这是**验证动作**不是修复。当前配置已收敛（`bind=localhost` + `server-ip=127.0.0.1`） |
| 8 | **OPS-10/12/14 三条脚本本体真跑** | 属**禁令脚本**（会写生产存档/发布/演练），本轮不跑 | 你按 §4 的时机自行跑（计划任务冒烟 / 发布自检 / 恢复演练） | OPS-10 的"轮转致假失败"已修并有自测，但**真 Task Scheduler** 未跑过 |

## 8.5 本轮新增的风险（5 条，都已定位、都不需要回滚）

> 详细"现象↔判断"见 `fix-verify.md` §12.6。这里只列你要知道的。

| 级别 | 条目 | 你会看到什么 | 怎么办 |
|---|---|---|---|
| 中低 | **plan3D 预算把"病态图一次算完"换成"分段走"** | 极复杂地形下 bot 分段移动，日志出现「预算用尽…不代表没有路」 | **正常现象**。嫌频繁就调 `walkTo({planMaxMs: 600})`；**不要**改默认 200 |
| 低 | `NODE_ENV=development` 会开严格回合模式 | 只在开发者用该变量跑**真 bot** 时才可能因嵌套真抛 | 生产不设它即可（已 grep 确认 Dockerfile/compose/scripts 都没设） |
| 低 | 台账措辞：`shouldFlushMemoryFor` 是**类方法**非"导出的纯函数" | 只影响读台账的人 | 已在本节与 §12.3 标注 |
| 低 | **t23 跑 viaproxy 留下的未跟踪文件**（我发现的） | `git status` 里 `mindcraft/services/viaproxy/` 多出 7 个 `??` yml + `logs/ jars/ plugins/ viabedrock/ saves.json`（23:54–23:55） | **别提交**。二选一：删掉这些运行产物（留 `README.md`），或把它们加进 `.gitignore`（注意别连 `README.md` 一起忽略） |
| 低 | 部分单测吃默认 200ms 预算 | 慢机器上 `path3d_tunnel_unit` 等**理论上**可能偶发 BUDGET 红 | 现用例地图极小（实测 3/3 秒过）；建议给单测显式传 `maxMs: Infinity` |

## 8.6 变更清单增量（相对 §5，r12）

| 仓库 | 增量 |
|---|---|
| `mindcraft/` 子仓 | 现 **34 改**（t21 时点 31 改，r12 新增 **3 个**：`src/agent/library/skills.js`、`src/agent/library/nav_core.js`、`tools/test_codes.mjs`）。`path_3d.js` 与 `executor.js` 原本就在清单内（r11 已改，r12 又在其上继续改）。<br>未跟踪：`docker-compose.smoke.yml`（t5 新增，**应提交**）+ **7 个 `services/viaproxy/*` 运行副产物（**不应提交**，见 8.5）** |
| 根仓 | **无新增代码文件**；`scripts/` 下 r12 未改脚本（t22 改的 `install-backup-task.ps1` 已在原清单内） |
| 文档 | `docs/audit-r11/` 现有 **21 个 md**（本次未新增文件，只追加两节：`fix-verify.md` §12、本文件 §8） |

> 提交提醒不变：**根仓 commit 不含 `mindcraft/`**（`.gitignore` 有 `/mindcraft/`），必须 `cd mindcraft` 单独提交；`services/viaproxy/` 的运行副产物**先清理再提交**。

---

*§8 产出：`docs/audit-r11/fix-00-修复台账.md`（t27 r12 增补）。复核明细见 `fix-verify.md` §12。*

---

# 9. r13：启动路径零门禁（用户决策）

> - 产出：`t35`（scribe，2026-11-16）。**只读源码，唯一写入是 `docs/` 下这三个 md**；未跑 `-Apply`/provision/release/backup/restore-drill/compose-smoke，未起容器，未 commit。
> - 本节是**给你看的一页**：为什么删、现在什么行为、保留了什么、还敞着什么风险、什么时候该去收口。
> - **代码侧复核 + 全量证据**：`fix-verify.md` §13（同一次任务产出的独立复核）。

## 9.0 一句话

**双击 `启动面板.bat` 就起：它不检查 ACL、不检查 RCON、不问任何问题。**
安全检查从"每天点一下的那条路径"上整体搬走了，变成 `scripts\harden-credentials-acl.ps1` —— **你想跑才跑**的体检工具。

## 9.1 为什么删（成本对比，不是安全教科书）

| | 代价 |
|---|---|
| **发现问题的成本** | **低**。一条只读体检命令就能列出"哪些目录/文件过宽"，随时可跑，不影响任何人。 |
| **把问题变成用户负担的成本** | **高**。门禁放在 `start-panel.ps1` ⇒ **每一个拿到这个仓的人**第一次双击就被挡住，得先做一轮 ACL 手术才能玩；换台机器、重装系统、复制一份仓库，都要再来一次。 |

再叠加三条**本机事实**，删的理由就更硬：

1. **本机**人类**可交互登录的账户只有 `zeh` 与 `Administrator`，两个都是管理员。** 而 ACL 对管理员**基本无效** ——
   管理员可以先 `takeown`/改 DACL 再读写。所以在"本机只有这两个账户"这个真实威胁模型下，
   ACL 收口**提供不了保护**，只提供"看起来很安全"。
   （⚠ 本机还另有两个**非管理员**的启用账户 `CodexSandboxOffline/Online`，那是 agent 沙箱工具链建的
   —— 它们确实会落在 `Authenticated Users` 里，把风险前提**字面上**满足了。完整推导见 **§9.4.1**。）
2. **真正常见的威胁是"以 `zeh` 身份跑的恶意程序"**（下载的 exe、被投毒的 npm 依赖、某个插件）。
   它跑起来就是 `zeh`，ACL 认的就是 `zeh` ⇒ **一点用没有**。
3. **门禁放错了位置**：它把"机器安全基线"这个**部署者/使用者的选择**，压在**每天点一下的按钮**上。
   一个 Minecraft bot 面板，"点一下就该起来"是产品契约。

## 9.2 现在的行为

| 时机 | 行为 |
|---|---|
| 双击 `启动面板.bat` | 直接起。**不检查 ACL、不检查 RCON、不问任何问题、没有任何"要不要继续"的确认** |
| RCON 暴露（`enable-rcon=true` 且 `server-ip` 为空） | 只打**一行提示**并继续启动。当前 `server-ip=127.0.0.1` ⇒ **平时这行也不出现** |
| 缺判据库 / 缺自检脚本 | 只警告（按"无法判定"处理），继续启动 |
| token 的 DACL | **静默收紧**（保护它自己刚写出来的文件；不阻断、不要求你做任何事） |
| 真出问题（缺 java / 缺 jar / 端口被占 / bot 没进游戏） | 照旧 **exit 1 + 给出可照做的修法** —— 删掉的只是"安全门禁"，**不是"出错处理"** |

## 9.3 保留了什么

1. **`scripts/harden-credentials-acl.ps1` 作为可选体检工具**：默认只读、不改任何东西；`-Apply` 才改；
   `-Rollback` 两步可逆；`-Scope plugins` 只看/只收最要紧的目录；`-Summary` 给想复用判据的人。
   **没有任何启动脚本引用它**（`grep` 见 §9.7）。
2. **RCON 判据与它的接线**：`scripts/lib/rcon_exposure.ps1`（`Read-RconBinding` / `Resolve-RconExposureGate`）
   与 `start-panel.ps1` 的调用**一行未改** —— 判据没错，错的是"用它在每天点一下的地方拦人"。
3. **全部出错处理**：`-DryRun` 演练模式、`Wait-EnterIfInteractive`（非交互不挂死）、`EAP=Stop`、
   各处显式标注的容错点。
4. **测试契约**：`ops-regression` 的两组断言**反向改写**（不是删掉、也不是放宽）—— 见 §9.7。

## 9.4 敞着的风险（诚实清单，不美化）

| 风险 | 触发前提 | 现在现实吗（**我实测过，见 9.4.1**） |
|---|---|---|
| **`server\plugins` 对非管理员本机账户可写** ⇒ 能投 jar ⇒ Paper 加载即以运营者身份执行代码 | **存在非管理员的本机账户**，且该账户能访问这个目录 | ⚠ **前提"字面上成立"**：本机确有 **2 个非管理员账户**（`CodexSandboxOffline` / `CodexSandboxOnline`，**agent 沙箱工具建的**），而 `server\plugins` 给了 `NT AUTHORITY\Authenticated Users:(M)` ⇒ **它们按 ACL 确实能写**。但它们不是给人登录的账户（`Last logon = Never`）⇒ 见 9.4.1 的判断 |
| `config\*` / `backups\*` / `logs\*` / `web\*` / `scripts\*` 对非管理员账户可写（能改配置/看备份/改脚本） | 同上 | ⚠ 同上（`config` 实测：`Authenticated Users:(M)` + `Everyone:(CI)(DENY)(DC)` 沙箱注入 + `S-1-4-…:(W,D,DC)`） |
| 仓库父目录（如 `E:\`）的继承规则仍会给新文件同样的权限 | — | 是。这是"只收紧本仓库"的天花板；要根治得改整机策略（不在本仓库范围） |
| RCON 口令若有人把 `server-ip` 改回空 | 有人改 `config/network.json` 的 bind 回 `all` | 那时会打一行提示；口令长度见 §4.2 |
| **ACL 对"以管理员身份运行的恶意程序"完全无效** | 任何情况 | **无解** —— 这恰是 §9.1 第 1 条的理由 |

> 一句话：**门禁挡不住的威胁，才是本机真正存在的那些威胁。**

### 9.4.1 一处必须说清的事实（我实测的，别照抄"两个都是管理员"就下结论）

任务书里的前提写成「本机能交互账户只有 `zeh` 与 `Administrator`，**两个都是管理员** ⇒ 风险当前不满足」。
**这句话对人成立，对机器不完整。** 我实测（2026-11-16，只读命令）得到三条事实：

```
Get-LocalGroupMember Administrators  →  LAPTOP-GDE992NS\Administrator
                                        LAPTOP-GDE992NS\zeh            ← 只有这两个，都是管理员 ✓
Get-LocalUser (Enabled)              →  zeh / CodexSandboxOffline / CodexSandboxOnline
                                       ↑ 后两个是**非管理员**的启用账户（agent 沙箱工具创建）
                                     →  Local Group Memberships: *CodexSandboxUsers *Users
                                        Password required: Yes / Last logon: Never

icacls "server\plugins"              →  NT AUTHORITY\Authenticated Users:(I)(M)     ← Modify
                                        BUILTIN\Users:(I)(RX)
```

**怎么读这三条**：

1. **人类可交互登录的账户只有两个，都是管理员** ⇒ §9.1 的论点（ACL 对"你以 `zeh` 身份跑的程序"无效）**完全成立**。
2. **但"存在非管理员的本机账户"这句话在本机是真的** —— 那两个 `CodexSandbox*` 账户属于 `Users` ⇒ 属于
   `Authenticated Users` ⇒ 按上面那条 `(M)`，**它们对 `server\plugins` 有写权限**。
3. **它们是谁**：是 **agent 沙箱工具链**为了"以低权身份跑 agent"而创建的账户（`S-1-4-…` 那些 ACE 与
   `Everyone:(DENY)(DC)` 也是同一批工具注入的，见 `fix-net.md` §4 的 SEC-11 核对）。**不是给你或家人登录用的。**

**所以准确的结论是**：

- 如果你**不把 agent 沙箱本身当成威胁**（它就是你现在用的这套工具链，本来就有你仓库的读写权），
  ⇒ 这两个账户**不增加**现实风险，**不收口是合理的**（§9.1 的论点不变）。
- 如果你**要防"沙箱 → 运营者"的提权**（沙箱里跑的代码投一个 jar，等你下次启动服务端时以你的身份执行），
  ⇒ 这就是 `server\plugins` 那条 `Authenticated Users:(M)` 的意义，**该跑 `-Scope plugins -Apply`**（只收这一个目录，代价最小）。
- 无论哪种，**"有外部的人/程序能登录这台机器"才是唯一需要无条件收口的情形**。

> 这也是为什么 harden 脚本的只读体检会把这类 ACE 判成 too-broad：**判据没错**，错的只是"把它变成每天启动的前置条件"。
> 现在它是"你想看就看"的报告 —— 要不要动，取决于你上面怎么回答。

## 9.5 什么情况下该去收口（跑 §4.1 的 `-Apply`）

满足**任一条**就该去跑（命令与代价见 §4.1）：

1. **新增了非管理员的本机账户**（家人用 / 远程登录账户 / 某个服务或工具的专用账户）—— 这是**唯一真正必要**的条件；
2. 这台机器**不再只有你一个人用**（多人共用、给朋友开远程桌面）；
3. 你把 `server\plugins` 的 jar 来源从"自己写"变成"别人给的"（第三方插件）；
4. 你要把仓库搬到**共享目录 / 网络盘 / 其它机器**上；
5. **（新增，见 9.4.1）** 你把 agent 沙箱/自动化工具链视为需要防的提权面 —— 那就至少跑一次
   `-Scope plugins -Apply`（只收 `server\plugins` 一个目录，最小代价）。

反之，只要"这台机器只有你、且能登录的人都是管理员、且你不防自己的工具链"，**不收口是完全合理的**。

## 9.6 这次"文档收口"改了什么（防止下次又有人照旧文档做手术）

> 起因：代码已经零门禁，但**文档还写着"必做、否则启动会被挡"**。下一个读文档的人（包括未来的我）会照做一遍无用的手术。

| 文件 | 改动 |
|---|---|
| **本文件** | 顶部加 r13 横幅（"读到 X → 现在的事实 Y"）；§0「6 类必须」、§2.2①、§3#2/#3、§4 标题与 §4.1/§4.2、§7.3、§8.0、§8.2、§8.4#1/#4 逐处更正或明确标注为历史；新增本节 §9 |
| **`fix-acl.md`** | §0 的「上线顺序：必须先 `-Apply` 面板才能启动」与 §7 第 1 条同理更正；顶部横幅加一行指向本文件 §9 / `fix-verify.md` §13 |
| **`fix-verify.md`** | 顶部加"哪些结论已被 r12/r13 覆盖"；§10 第 8 条与 §10.2 的「只能靠你亲手做 `-Apply`」更正；**新增 §13（r13 复核：四态复核 + 全量证据）** |

**没改的（有意保留）**：

- `docs/audit-r7/*`、`docs/audit-r11/00-全局扫描报告.md`、`security.md` 等**审计输入与历史轮次记录**：
  它们是"当时要求这样做"的证据，改了就等于篡改审计链。当前事实以本文件 §9 与 `fix-verify.md` §13 为准。
- `scripts/` 下任何源码（本任务只读）。

## 9.7 代码侧复核结论（不信台账，看代码 + grep + 真跑）

| 复核项 | 结果 |
|---|---|
| `start-panel.ps1` 的 `param()` | **只剩 `[switch]$DryRun`**（`:18-24`，其余全是注释） |
| `start-panel.ps1` 里 ACL 相关代码 | 只剩 **token 的 `icacls`**（`:590-591`，保护它自己刚写的文件，静默、不阻断）；**无** `harden-credentials-acl.ps1` 调用、**无** ACL 门禁段、**无** `-AllowUnprotectedAcl`/`-AllowUnprotectedRcon`/`-StrictAcl`、**无** `[门禁]` 文案（各词 grep **0 命中**） |
| `start-panel.ps1` 的 RCON 段 | 判据接线仍在（`Read-RconBinding` / `Resolve-RconExposureGate` / `-VerifyExitCode`）；**段内 `exit 1` = false**（按段切片判定：段长 1355 字符，`hasExit1=false`） |
| `provision.ps1` | `harden`/`acl` **0 命中** ⇒ 无 ACL 调用（本来就没有，比"加了再删"更干净） |
| `release.ps1` | 无 `harden-credentials` 调用；唯一 ACL 相关是 **`Protect-TempFileAcl`**（`:219-225` / `:719`），那是 OPS-12 收紧它自己的临时 env 文件，**不是启动/发布门禁** |
| `scripts/tests/ops-regression.mjs` | 两组断言**反向改写**（不是删）：`:271-272`「start-panel 不再引用 ACL 体检脚本」、`:781-806`「RCON 段不再 exit 1 / 无逃生门 / 缺判据库只警告 / 判据接线仍在 / 提示点明爆破」、`:893-915`「行为：未验证 ⇒ 不阻断，继续到 `[0/4]`」+「带旧参数会被 PowerShell 拒绝」。**这是需求变更导致的契约变更**，不是有人把测试改坏了 |
| `启动面板.bat` | 只有 `powershell -File scripts\start-panel.ps1` + 出错 `pause`，**无任何门禁/开关** |
| **真跑 `-DryRun`** | **EXIT=0**，跑完 `[0/4]`→`[4/4]` + 「[DRYRUN] 演练完成」；输出里 `门禁`/`拒绝启动`/`AllowUnprotected`/`StrictAcl` **各 0 命中** |

**剩余引用清单（逐条判定）**：

| 位置 | 内容 | 判定 |
|---|---|---|
| `scripts/start-panel.ps1:68-69` | 注释「★ r12：门禁的"定点修法"提示里要写出**当前账户**…所以必须在门禁段之前就有这个值」 | ⚠ **过时注释**：它指的门禁段已不存在；`$me` 仍被 token 段使用，代码无害。**只影响读代码的人**。属 `scripts/` 写域，本任务不改（建议后续顺手删这行注释） |
| `scripts/provision.ps1:607-608`、`:705` | 注释「与启动门禁同一份」 | ✅ **可留**：判据库确实是同一份（`lib/rcon_exposure.ps1`），只是那句"启动门禁"应理解为"启动时的 RCON 提示"。措辞可优化，非错误 |
| `scripts/deny-rcon-25575-in.ps1:67`、`:377`、`:389` | 注释与提示里提到「start-panel 的门禁」 | ⚠ **过时措辞**（"门禁会拒绝启动"已不成立）。`scripts/` 写域，本任务不改 |
| `scripts/harden-credentials-acl.ps1:28-45`、`:80-81`、`:413`、`:431` | 提到"门禁分级""供 start-panel 的硬门禁用" | ✅ **可留**：`:413` 已明确写「目前**没有任何启动脚本依赖它**（r12 之后启动路径零门禁）」。历史演进说明 |
| `scripts/tests/ops-regression.mjs` | 断言里的「门禁」「逃生门」字样 | ✅ **必须留**：它们是在断言"**不再有**门禁"，字样是被断言的对象 |
| `docs/audit-r7/*`、`docs/audit-r11/security.md:124`、`00-全局扫描报告.md` | 要求"把体检升级为门禁" | ✅ **必须留**：审计输入原文。当前事实见本节与 `fix-verify.md` §13 |
| `scripts/compose-gate.mjs` / `compat-lock.mjs` / `compose-smoke.ps1` / `release.ps1:330` / `stop-panel.ps1:52` 的「门禁」 | 指的是**发布/产物/挂载/版本**门禁 | ✅ **完全无关**：与 ACL/RCON 安全门禁不是一类东西，**不许删** |

## 9.8 全量证据（本轮重跑，逐条原样）

> 注意 CWD：`unit_all` 与 `test_codes` 在 `mindcraft/` 下；`typecheck` 在 `web/` 下。

| # | 命令（CWD） | 原样结果 |
|---|---|---|
| 1 | `cd mindcraft && node tools/unit_all.mjs` | 见 `fix-verify.md` §13.5（本轮重跑） |
| 2 | `cd . && node scripts/tests/ops-regression.mjs` | `ALL PASS: 194 passed, 0 failed` |
| 3 | `cd . && node scripts/tests/acl-regression.mjs` | `ALL PASS: 31 passed, 0 failed` |
| 4 | `cd . && node scripts/tests/compat-lock-unit.mjs` | `PASS  11 项全部通过：锁的通过/拦下口径都可复现` |
| 5 | `cd . && node scripts/compose-gate.mjs` | `PASS  compose 可解析，每个 service 的 environment 至多一处…` |
| 6 | `cd web && npm run typecheck` | 无诊断输出，`TC_EXIT=0` |
| 7 | `cd mindcraft && node tools/test_codes.mjs` | 见 `fix-verify.md` §13.5（本轮重跑） |
| 8 | `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-panel.ps1 -DryRun` | `DRYRUN_EXIT=0`；`[0/4]`→`[4/4]`；禁用词 `门禁`/`拒绝启动`/`AllowUnprotected`/`StrictAcl` 各 0 命中 |

> 计数变化说明（两条都核过原因，不是"放宽断言"）：
> - `acl-regression` 从 `27 passed/1 skipped` 变为 `31 passed/0 skipped`：`acl-regression.mjs` **文件本身未被修改**
>   （`git status` 干净）。本机现在**有** `mindcraft\.mindserver-token`（mindserver 正在跑），于是那条原本
>   SKIP 的"运行时产物"用例展开成 **4 条实断言**（存在 / DACL 已断开继承 / 无过宽主体 / 仍有 ACE）
>   ⇒ 27+1skip 变 31+0skip。**它现在真的判得更严了**（多了 3 条真断言）。
> - `ops-regression` 由 r12 的 `195 passed` 变为 `194 passed`：`scripts/tests/ops-regression.mjs` 相对 HEAD 为 `M`，
>   t30 把「start-panel 接进 ACL 体检」等断言**反向改写**（见 §9.7 的行号），断言条数随之净减 1。
>   **本轮实测 194/0，无 FAIL。**

---

*§9 产出：`docs/audit-r11/fix-00-修复台账.md`（t35 r13 收口，只读复核 + 唯一写入 docs/）。*

# 第十一轮审计 · 行级复核与误报剔除（verify）

- 复核对象：`docs/audit-r11/` 下的 `security.md`（11 条）、`perf.md`（15 条）、`core.md`（17 条）、`web.md`（21 条）、`ops.md`（20 条），共 **84 条**。
- 复核方式：**只读**。对每条发现打开 `file:line` 附近上下文逐行比对；对"某处不存在某调用"这类负面结论用全仓 `grep` 反证；对 ACL / 口令长度等可测量项直接实测（`icacls` / `Get-Acl` 只读）；对历史结论交叉核对 `docs/audit-r6`~`r10` 与 `docs/audit-r8/00-修复验收记录.md`、`docs/audit-r9/00-债务清理验收记录.md`、`docs/audit-r10/00-第十轮验收记录.md`。
- **未改动任何源码 / 配置 / 系统状态**；未执行任何 `-Apply`、`-Verify`、备份、演练脚本。本文件是唯一写入物。
- 本文只给复核结论，**不重写**原发现正文；要看证据与修法请回原报告。

---

## 0. 核对结论统计

| 类别 | 条数 | 说明 |
|---|---|---|
| 保留（行号准确、结论成立、严重度合适） | **69** | 逐条打开上下文核对通过 |
| 修正后保留（结论成立，但行号或关键表述需更正） | **7** | PERF-01、PERF-03、PERF-05、PERF-13、CORE-12、OPS-07、OPS-20 |
| 严重度校准（结论成立，级别建议调整） | **6** | PERF-09、PERF-10、CORE-09、WEB-09、WEB-10、OPS-02 |
| 剔除（误报，与代码事实不符） | **2** | WEB-21、OPS-18 |
| 合计 | **84** | — |

**去重（同一根因合并，不重复计数）3 组**

| 合并组 | 涉及条目 | 合并后建议 |
|---|---|---|
| A | PERF-02 + PERF-03 | 一条「`walkTo` 每轮同步重做全量地形装载」：球扫描（`executor.js:42,1018,1077` + `terrain3d.js:346,358-359`）与 `plan3D` 的 bbox 全量装面（`path_3d.js:126-135,144`）。根因同一（每轮无缓存、无增量、无让出），修法也同一（分块缓存 + 整数键 + 让出事件循环） |
| B | PERF-06 + WEB-08（前半） | 一条「`visibilitychange` 监听从未注册 ⇒ rAF 常驻」：位置 `web/src/components/TerrainCanvas.vue:269-280` 定义、`:353` 只 remove。性能视角（PERF）与前端视角（WEB）是同一处代码 |
| C | SEC-03 + OPS-08 | 一条「ACL 体检只警告不阻断，且只认 `exit 3`」：`scripts/start-panel.ps1:320-328`（`:324` 只判 3、`| Out-Null`、警告后继续）。SEC 侧强调"覆盖面声明了没落地"、OPS 侧强调"其它退出码静默"，同一次改动即可一并修掉 |

**历史交叉核对标注 6 处**（详见 §4）

- **回归 / 声称已修但未落地 4 条**：WEB-08（+PERF-06）对应 r6 W13、WEB-02 对应 r6 #65、SEC-03 对应 r6 #55、OPS-19 对应 r8 #12。
- **门禁盲区 2 条**：PERF-05（单测 PASS 掩盖生产未接线）、CORE-02（`no-floating-promise=0` 门禁不覆盖 `this.method()` 调用）。

---

## 1. security.md（11 条）—— 11 保留

| ID | 结论 | 正确行号 | 校准后严重度 | 理由 |
|---|---|---|---|---|
| SEC-01 | 保留 | `scripts/harden-credentials-acl.ps1:57` ✓；`:47-56`、`:138-139`、`:189` 均核对命中 | 高（不变） | `:57` 确为 `$dirTargets = @('mindcraft')`；`:189` 确为 `if ($IncludeParents -or $GuardParentWrites)`（默认不启用）。实测：`server/`、`server/plugins`、`config/`、`backups/` 均含 `NT AUTHORITY\Authenticated Users:(I)(M)` 与 `(I)(OI)(CI)(IO)(M)`；对照 `mindcraft` 为 `(OI)(CI)(RX)`。插件目录可写=装载 jar 即代码执行，链完整 |
| SEC-02 | 保留 | `server/server.properties:38,54,64` ✓；`config/network.json:9,13,14-16` ✓；`:8` `_剩余风险` ✓ | 高（不变，但属"已识别待拍板"） | 实测 `online-mode=false` / `server-ip=`（空）/ `white-list=true`；`network.json` `bind:"all"` + `onlineMode:false` + `players:["HEAVENZEH"]`。离线模式 UUID 由名字派生、白名单只比名字 ⇒ 改名冒用成立。定级正确，且报告已诚实标注"项目已识别、三选一未落地" |
| SEC-03 | 保留（并入去重组 C） | `scripts/start-panel.ps1:320-328`（`:323` 调用、`:324` 只判 3、`:327` 结束）✓；`harden-credentials-acl.ps1:47-56`，`:55` = `'config\*.json'` ✓ | 中（不变） | 实测 `config/network.json` 仍是 `Authenticated Users:(I)(M)`（未 protected）。`:324` 只认 exit 3 且仅 `Write-Warn2` 后继续启动 ⇒ "体检红→警告→照常启动"稳态成立 |
| SEC-04 | 保留 | `config/backup.json:11` = `"excludeSecrets": true` ✓；`scripts/backup-world.ps1:81`（文档化"不传则按 config"）✓、`:181` `$secretsSource = 'config/backup.json'` ✓、`:1033` 脱敏提示 ✓ | 中（不变） | 消费链与落点均核对到位；`config/` 可写（SEC-03 实测）使"改一行 JSON 就绕开文件级加固"成立 |
| SEC-05 | 保留 | `server/server.properties:14,46,47,54` ✓；`scripts/deny-rcon-25575-in.ps1:12` ✓ | 中（不变） | `:12` 原文确为"rcon.password 已从 32 位轮换为 48 位随机串"；实测 `server.properties:46` 的值为 **32 个 hex 字符** ⇒ 注释与事实不符，成立。硬编码口令未在本文复述 |
| SEC-06 | 保留 | `mindcraft/src/mindcraft/mindserver.js:2716` ✓、`:890` ✓ | 低（不变） | `:2716` 确为 `target.socket.emit('chat-message', curAgentName, json)` 整份转发；`:890` 为白名单拷贝。补充实证：下游 `conversation.js:196`（`ignore_until_start`）与 `:206`（`received.start`）确实消费这两个键，`:212` `convo.queue(received)` 整份入队 ⇒ "多余字段真能生效"成立 |
| SEC-07 | 保留 | `web/src/api/ack-core.mjs:97-99` ✓；`web/src/api/socket.ts:166`（8s）、`:188-213` ✓ | 低（不变） | `UNKNOWN_RESULT` 分支与 8s 超时均确认；服务端无请求号/去重表。属"结果未知→人工重试→重复执行"的可用性缺陷，列低合适 |
| SEC-08 | 保留 | `auth_gate.js:301` ✓；`mindserver.js:1904-1906`、`:1926`、`:1977`、`:1982-1985` ✓ | 低（不变） | `SAFE_RUNTIME_SETTINGS` 含 `minecraft_version`；`:1984` 直接 `candidates.push(preferred)` → `:1906 mcAssetsFactory(ver)`；`itemName` 白名单 `:1977` 与 `:1926 catch{}` 也确实限制了影响面。定级 low 合理 |
| SEC-09 | 保留 | `mindcraft/src/agent/speak.js:193` ✓ | 低（不变） | `tts_${Date.now()}.mp3` 与 `fs.writeFile` 覆盖语义均核对；同毫秒冲突与 `unlink` 容错（`:201`）也在 |
| SEC-10 | 保留 | `mindcraft/package-lock.json:3761-3790` | 低（不变） | `node_modules/mineflayer-utils@0.1.4`，`:3786-3790` 为 `mineflayer-utils/node_modules/mineflayer@2.41.0`（另有嵌套 `@types/node@14.18.63`、`minecraft-data@2.221.0`）。与主干钉版并存属实；`src/` 无 `require('mineflayer-utils')` 的"很可能不可达"判断保留 |
| SEC-11 | 保留（待确认） | 实测 `icacls 'E:\我的世界ai'` 末行 | 待确认 → 建议降为「环境性观察」并单列 | 实测确有 `Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)`。**补充证据（原报告缺）**：同一批 ACL 上还有一个未登记主体 `S-1-4-48068235-1068318981:(I)(W,D,DC)`（出现在 `config/` 与 `config/network.json`，不在 `mindcraft/`）。这两者更像是**本机工具链/沙箱（DSH 会话沙箱）留下的**，而不是仓库缺陷；因此建议从"安全缺陷"降级为"环境事实待确认"，且不要写进修复清单（改它属于改环境，不属改仓） |

---

## 2. perf.md（15 条）—— 9 保留 / 4 修正 / 2 校准

| ID | 结论 | 正确行号 | 校准后严重度 | 理由 |
|---|---|---|---|---|
| PERF-01 | **修正**（行号偏移 2–7 行） | `mindserver_proxy.js:196-205`（full 全表 bbox + `boxSurfaces`）、**:210-215**（遍历①算 bbox）、**:220-225**（遍历②LOD 过滤）、**:230-236**（遍历③填 typed array）、**:244**（`readFails(ttlMs:Infinity)`）、**:261-262**（两处 base64） | 高（不变） | 结论完全成立（三次遍历 + 全表装载 + base64×1.33 + `ttlMs:Infinity`）。原报告写的是 `210-222 / 231-235 / 237-244 / 246 / 254-255`，与实际各差 0–7 行，按上表更正 |
| PERF-02 | 保留（并入去重组 A） | `executor.js:42`(SCAN_R=36)、`:63`(LOOK_AHEAD=16)、`:65`、`:900`、`:1018`、`:1058-1060`(maxNodes 80000/margin 24)、`:1077`、`:1092` 全部 ✓；`terrain3d.js:346`、`:358-359`(SCAN_MAX_RADIUS=32) ✓ | 高（不变） | 逐行命中。`SCAN_R=36` 与硬夹 `≤32` 的口径不一致也确认（作者自己在 `:354-357` 注释里写了原因） |
| PERF-03 | **修正**（行号偏移 2–6 行；已并入去重组 A） | `path_3d.js`：bbox `:126-131`、`boxSurfaces :133`、字符串键 Map `:134-135`、`readFails :144`、A* 容器 `:245-247`、主循环 `:255` | 高（不变，但建议与 PERF-02 合并为一条） | 原报告 `132-141` / `146` 偏差 2–6 行。bbox 按"起点到终点对角线 + margin"扩张、`key()` 字符串键、`maxNodes=80000` 均确认 |
| PERF-04 | 保留 | `executor.js:440` ✓；`query_safe.js:235`（`fallRisk` 在 `:225`，`:234-235` 再查列）✓ | 中（不变） | 每步两条同步列查询确认；`col.find(c => c.y === ...)` 线性扫也在 `:441` |
| PERF-05 | **修正**（负面结论过于绝对） | `terrain3d.js:711`（`pruneFails` 定义）、`:627-630`（`recordFail` upsert）、`:641-652`（`readFails`）、`mindserver_proxy.js:244` | 中（不变） | **"全仓无调用者"不准确**：`mindcraft/tools/terrain3d_unit.mjs:72` 在调用它（r5/r6 的 `PASS pruneFails 删除过期行` 就是这条用例）。准确表述应为「**生产代码**无调用者，只有单测在调」——结论（`fail` 表只增不清、地图请求 `ttlMs:Infinity` 全表读）仍然成立，且这正是"有用例、没接线"的门禁盲区（见 §4） |
| PERF-06 | 保留（并入去重组 B） | `TerrainCanvas.vue:269-280`（`visible`/`loop`/`onVisibility`）、`:353`（仅 remove） | 中（不变） | `grep -rn "addEventListener\|visibilitychange" web/src` 全仓只命中 `:353` 这一行 remove ⇒ `visible` 恒 `true`、rAF 永续。**且属 r6 W13 的回归/未落地，见 §4** |
| PERF-07 | 保留 | `agent.js:1150-1154`（只传 `update`）、`heartbeat_loop.js:35-43`（`maxIterations=Infinity`、`shouldStop=()=>false`）、`:49-61` | 中（不变） | 生产确不传 `shouldStop`/`maxIterations`；`:54-60` 的 catch 只 `warn` 后继续 ⇒ 断线后按 300ms 刷日志成立。"3.3 行/秒≈1.2 万行/小时"的算式也对得上 |
| PERF-08 | 保留 | `history.js:344-400`（`save()`，`:380` 写 tmp、`:381` rename）、`:424-427`（`capSize`/`byteLen`）；`agent.js:790`、`:929`、`:1236` | 中（不变） | 调用点三处确认（另 `:1216 saveMemoryQuietly` 定义）。多次 `byteLen`（各一次全量 `JSON.stringify`）+ 落盘再序列化一遍 ⇒ "每条消息 2–4 次 20KB 级序列化"成立。注意 r8 P1-2 的原子写仍在位（`:378-387`），本条与它不冲突 |
| PERF-09 | 保留，**降级** | `board_client.js:206-218`（`_dirty` 在 `:211-212`） | 中低 → **低** | 结论成立（全仓 `_dirty` 仅这两处赋值，无读无清）。但量级被高估：集合元素是 job id 字符串，增长上限 = 历史上出现过的不同 job id 数（受任务板生命周期约束），且**无功能影响**（纯语义死代码）。按"影响×可复现性"应列低 |
| PERF-10 | 保留，**降级** | `outcome.js:18-20`；`action_manager.js:518-536`（`MAX_OUT=1500` 在 `:526`，`bot.output=''` 在 `:534`） | 中低 → **低** | 写入侧无上限成立（唯一入口 `logLine` 无 cap）。但报告写的是"每步 `logLine`"，实测 `logLine` 只有一个调用点（`library/skills.js:135`），且动作结束/中断时 `clearBotLogs()` 会清空（`action_manager.js:420/460/510`）；"几十万字符 / 数百 MB 字节搬运"属未实测的假设量级。降为低并要求先补打点 |
| PERF-11 | 保留 | `backup-world.ps1:923` ✓、`:1006`（`pluginJars` 逐条目 SHA256）✓；`verify-world-backup.ps1:267` ✓、`:447` ✓ | 中低（不变） | 四处均命中，全量哈希重复计算成立；属运维路径，非在线路径，中低合适 |
| PERF-12 | 保留 | `agents.ts:300` ✓、`world.ts:470`（`ensureClock` 在 `:468-471`）✓、`IdentityPanel.vue:287`（`:290` 有 clearInterval）✓、`ChatStream.vue:116` ✓ | 低（不变） | 三路 1 Hz 定时器 + `v-for="m in store.chat"` 无虚拟滚动均确认 |
| PERF-13 | **修正**（行号偏 1 行） | `terrain_view.js:48-53`（建 Map）、`:66-73`（双层 cell 循环）、调用点 `skills.js:5818` | 低（不变） | 原报告写 `49-54`，实际建 Map 从 `:48` 起；其余命中。`32×32×16=16384` 次字符串键查表的算术正确 |
| PERF-14 | 保留 | `history.js:133-135` ✓ | 低（不变） | `JSON.parse(JSON.stringify(this.turns))` 确认 |
| PERF-15 | 保留 | `mindserver.js:3245` ✓、`:3300-3302` ✓、`:3308`（unref）✓、`:3246-3247`（重入保护）✓ | 低（不变） | 逐条命中；报告已诚实说明"常量级浪费，不是泄漏" |

---

## 3. core.md（17 条）—— 15 保留 / 1 修正 / 1 校准

| ID | 结论 | 正确行号 | 校准后严重度 | 理由 |
|---|---|---|---|---|
| CORE-01 | 保留 | `conversation.js:254-259`（判据 `:257`）、`:273-276`；`agent.js:658-668`（`shutUp` → `:667 endAllConversations()`）；`commands/index.js:534-539`（try/**finally**，无 catch） | 高（不变） | `:257` 确为 `if (this.activeConversation.name === sender)`，**无空值守卫**；`for...in` 逐会话调用 ⇒ 第 2 个会话必炸。上报链（finally-only → `handleMessage` reject → `agent.js:474` 裸调用 → 无 process 兜底）逐环核对通过 |
| CORE-02 | 保留 | `agent.js:473-474`、`:592`、`:1133-1136`；`conversation.js:106`、`:124`、`:383`；`mindserver_proxy.js:138-144` | 高（不变） | 7 处逐点核对：前 6 处确为裸调用/裸 fire-and-forget；第 ⑦ 处 `try{ this.agent.respondFunc(...) }catch` 对 async 拒绝无效，成立。**`grep -rn "unhandledRejection\|uncaughtException" mindcraft/src` 只有 `mindserver.js:562,568`**（控制面），agent 子进程确无兜底 ⇒ "一次拒绝即进程死"成立。唯一表述微瑕：③ 的 `resumeAction` 不是 `async` 而是 `return Promise.resolve(...)`（`action_manager.js:71-73`），效果等价 |
| CORE-03 | 保留 | `mindcraft.js:63-69`（检查）、`:72`（`agent_count++`）、`:74`（`registerAgent`）、`:80`（首个 `await getServer`）、`:99-110`（spawn 与写表） | 高（不变） | 行号与报告完全一致；`:63` 只看 `agent_processes[name].running && .process`，而该值到 `:110` 才写 ⇒ 并发两条都能穿过。`AgentProcess.start()` 的闸（`agent_process.js:132-135`）对不同实例无效的判断也成立 |
| CORE-04 | 保留 | `main.js:42-43,46-47,64-65,67-69,70-71,73-75`；`history.js:287-290`；`prompter.js:766-767` | 中（不变） | 裸赋值六处逐行命中（`MAX_MESSAGES`/`NUM_EXAMPLES`/`LOG_ALL` 均存字符串）；`get max_messages()` 的 `Number.isFinite` 判定（`history.js:289`）确认会把 `"50"` 丢弃。**另核对**：`grep -rn log_all_prompts` 无任何 bool 解析层（唯一消费点 `prompter.js:767`），所以 `LOG_ALL=false` 反向开闸成立 |
| CORE-05 | 保留 | `mindserver_proxy.js:106-118`（`:108` 置 connected、`:112` 只 log 后 return） | 中（不变） | 逐行命中；`this.connected = true` 与 `_killTimer` 清理都在注册**之前**，失败分支无重试/无 cleanKill ⇒ "假在线且看门狗失效"成立 |
| CORE-06 | 保留 | `mindserver_proxy.js:271-279`（`:277` `callback(null)`）；`mindserver.js:3281-3288`（`:3282` `hit?.ok`、`:3283` 覆盖 last_state、`:3288` `{...hit.state, sampleStale:false}`） | 中（不变） | 两端均命中。`fetchOne`（`:3256-3267`）对 `callback(null)` 也 resolve 成 `{ok:true,state:null}` ⇒ 空帧被标"新鲜"、且 `last_state` 被 null 覆盖导致 `:3289` 的复用分支也走不到，成立 |
| CORE-07 | 保留 | `agent.js:1251-1262`；`tasks.js:478-489`（`/clear` 广播 `:484-486`）；调用点 `agent.js:693` 与心跳 `:1162`（`update()` 每 300ms 调） | 中（不变） | 心跳→`update`→`checkTaskDone` 的 300ms 频率确认；副作用写在 `isDone()` 这类高频判定函数里也确认。**加固检查**：`task_end_policy.js:91-114` 的 `applyTaskEnd` 无 `_ended` 闩 ⇒ 收场后到进程退出之间会重放，成立 |
| CORE-08 | 保留 | `conversation.js:93-131`（`:103-109` 催 prompt）、`agent.js:692`（入口无串行化）、`:473-474` | 中（不变） | 两条入径均无互斥；`prompter` 只丢弃"被新消息取代的模型结果"、命令执行路径无对应闸，成立 |
| CORE-09 | 保留，**降级** | `prompter.js:149-155`（`writeFileSync(path, json, (err)=>{...})`） | 中 → **低** | 事实完全成立：`fs.writeFileSync` 第三参是 options，传函数等于空对象 ⇒ 回调与"Copy profile saved."永不执行；`new Error(msg, err)` 丢第二参。但**后果被高估**：写失败仍会同步抛出并被上层 catch（不是静默丢失），面板排障只差一行措辞。按"影响×可复现性"应列低 |
| CORE-10 | 保留 | `mindserver_proxy.js:349-366`（`:352` 名字回退、`:354` 硬编码 `./bots/...`、`:362` `bytes: raw.length`）；`history.js:64`（`botsRootOf()`） | 中（不变） | 三处均命中；`history.js:64` 确认写入侧走 `botsRootOf()`（可被 `MC_BOTS_ROOT` 覆盖）⇒ 路径不一致成立；`raw.length` 与 UTF-8 字节口径不符也成立 |
| CORE-11 | 保留 | `mindserver_proxy.js:337`；`tasks.js:408`（另 `:285-287`、`:434` 用的是 `this.data.task_id`/入参）；`agent.js:315`（`this.task = new Task(...)` 恒赋值）；`prompter.js:771` | 中（不变） | `:337` 的 `present: true, name: agent.task.task_id || null` 确认；`grep "this.task_id"` 只有 `:408` 的**读**、全文件无 `this.task_id =` 赋值 ⇒ 恒 false、`resetHellsKitchenProgress()` 是死代码，成立 |
| CORE-12 | **修正**（一处描述与代码不符） | `mcserver.js:152-153`、`:157-158`、`:45`；吞错点 `mindcraft.js:84-90` | 中（不变） | 主线成立：`version === "auto"` ⇒ `serverVersion = server.version` 可为 `null` ⇒ `:158 serverVersion.startsWith(v)` 抛 TypeError。**需更正的一处**：报告称"MOTD 为纯字符串时回调内未捕获异常"——纯字符串时 `response.description.text` 取到 `undefined`，走 `|| 'No description provided.'`，**不会抛**（只是丢掉 MOTD 文案）；只有 `description` 为 `null`/缺失时才抛。另 `mcserver.js:36-37` 的正则抽不到数字时 `numericVersion = null`，即 `:47 version: null`，才是本条的真实入口 |
| CORE-13 | 保留 | `conversation.js:103-114`（`:108` 翻倍、`:112` 复位） | 低（不变） | 无上限翻倍确认；`_clearMonitorTimeouts` 之外的复位路径只有 `:112`（不发催 prompt 时），成立 |
| CORE-14 | 保留 | `agent.js:923-926`（`:925` 缺 `{internal}`）；对照 `:881`、`:889`、`:895` 三处都传了；`:975` 注释自述"所有调用点都已显式传" | 低（不变） | 四处逐行比对，仅 `:925` 漏传，且与 `:975` 的注释直接矛盾 ⇒ "兼容性回归"的判断成立 |
| CORE-15 | 保留 | `main.js:31`、`:33-34`（`tasks[id]` 为 undefined 时 `settings.task.task_id` 抛）、`:48-49`、`:64-65`、`:87-91` | 低（不变） | 五处均命中；`for (let profile of settings.profiles)` 逐个创建、前 N-1 个已 spawn 后失败 ⇒ "半套启动"成立（`Mindcraft.init` 在 `:85` 已先跑） |
| CORE-16 | 保留 | `mindserver.js:3270-3277`（`:3273` 建 6s timer，只有 `:3275 unref`，无 clear） | 低（不变） | 命中；`round` 先 resolve 时该 timer 仍会活到触发，"稳态常驻 ~6 个待触发定时器"的量级也对 |
| CORE-17 | 保留 | `agent.js:548`（`this.bot.entity.position` 无守卫）、`:553`、`:558`、`:568-569` | 低（不变） | 逐行命中。补充：`bot.entity` 为 `undefined` 时抛在 `playerDeath`/`messagestr` 回调里，与 CORE-02 同一"无进程兜底"链路，可一并评估 |

---

## 4. web.md（21 条）—— 18 保留 / 2 校准 / 1 剔除

| ID | 结论 | 正确行号 | 校准后严重度 | 理由 |
|---|---|---|---|---|
| WEB-01 | 保留 | `EventsPanel.vue:85` ✓、`TeamPanel.vue:73` ✓、`IdentityPanel.vue:388/392/393` ✓、`StockPanel.vue:36` ✓、`main.ts:1-10` ✓ | 高（不变） | 五处模板取值全部命中（`e.kind.startsWith`、`t.members.length`、`p.aliases/avatars/retired_avatars.length`、`a.item.localeCompare`）；`main.ts` 全文 10 行确实无 `app.config.errorHandler`/`onErrorCaptured` ⇒ "脏一行白屏"成立 |
| WEB-02 | 保留 | `agents.ts:451-461`（`:452` 判锁、`:453` await、`:459` 置锁、`:461` 3s 释放）；`SetupView.vue:44-47`（`:44` await、`:46` 置 busy） | 高（不变） | 逐行命中，"锁在 await 之后才上"成立。**且属 r6 #65 的回归/语义丢失，见下** |
| WEB-03 | 保留 | `agents.ts:636`、`:654`（直写 `lastError`）；`:396-398`（15s 自动消失）；`:84-87`（`setError` 同时写 `lastErrorAt`） | 中（不变） | 四处命中；两条错误路径不写时间戳 ⇒ "一闪而过"或"永挂"两种表现都成立 |
| WEB-04 | 保留 | `agents.ts:639-658`（`:641-652` Promise + 31s 超时、`:653` 直接写 `terrainCache`）；`:74` | 中（不变） | 无请求代号、超时后迟到回执照写、断线不清缓存三点均确认 |
| WEB-05 | 保留 | `board.ts:69-85`（无 seq）、`:132-135`（`board:changed` 无防抖 + `loading` 忙时丢弃） | 中（不变） | 逐行命中；与 `world.ts` 七处 `RACE-GUARD` 的口径不一致也确认 |
| WEB-06 | 保留 | `config.ts:141-153`（`:153 return data as T`）；`SettingsView.vue:202-204` | 中（不变） | `call<T>` 只有 `as T`、无形状守卫确认；`config.data?.meta.policy` 单层可选链确认 |
| WEB-07 | 保留 | `world.ts:331`（`mergeEvents` 无上限）；`EventsPanel.vue:84`（`fmtAgo(e.at, clock.now)`）、`:88`（`payloadText` 两次） | 中（不变） | 三处命中；`clock` 为 `world.ts:465` 的 1 Hz `reactive` 确认 |
| WEB-08 | 保留（并入去重组 B） | `TerrainCanvas.vue:277-280`（`onVisibility`）、`:352-353`（只 remove）、`:79-90`（`_cap`）、`:55-59`（`buildTopIndex` 字符串键） | 中（不变） | 与 PERF-06 同一处代码；`grep addEventListener` 全仓零命中 ⇒ 死代码成立 |
| WEB-09 | 保留，**降级** | `terrain.ts:100`（首次）、`:116`（第二次 `b64ToBytes(res.types)`）、`:130-134`、`:143-145` | 中 → **低** | `types` 双解码与 `multi` 字符串键、`Math.min(...x)` 展开三处均命中。但"大图永远显示不出来"这一后果的前提（`res.bbox` 缺失）在**当前服务端不可达**：`mindserver_proxy.js:257` 每条成功响应都带 `bbox`。因此实际影响只剩"白解码一次 + 每面拼字符串"，按低处理并要求先补 `bbox` 缺失用例 |
| WEB-10 | 保留，**降级** | `QuickCommands.vue:32`、`:38`（`:17` `targetPlayer`、`:22-25` `fire`→`say`） | 中 → **低** | 拼接未转义成立（`!goToPlayer("${...}")`）。但报告自己已证明"不构成越权"（主体=面板操作者、服务端玩家名 `[A-Za-z0-9_]`）；真实后果只是"一次点击可能带出多条命令"。按低处理，修法照旧 |
| WEB-11 | 保留 | `agents.ts:328`（`chatGap = true`）、`:302-313`（connect 未复位）；`ChatStream.vue:126-128` | 低（不变） | 三处命中，语义漂移成立 |
| WEB-12 | 保留 | `agents.ts:311`（`socket.emit('listen-to-agents')`）；对照 `:155-169` | 低（不变） | 命中；服务端 `mindserver.js:2989-2992` 幂等也确认 ⇒ "只丢信息不产生副作用"的边界正确 |
| WEB-13 | 保留 | `world.ts:393`（`SECRET_KEY_RE` 带 `$` 锚）、`:395-404` | 低（不变） | 命中；"当前无实际泄漏、是第二道闸不达标"的定级合理 |
| WEB-14 | 保留 | `VaultView.vue:68-72`（`:70`）、`vault.ts:213`（`VAULT_MAX_VALUE_BYTES = 4096`） | 低（不变） | 命中；`String.length`（UTF-16 码元）与服务端字节口径不一致成立 |
| WEB-15 | 保留 | `vault.ts:104`（`/items` 未校验数组）、`:170-179`（`putVaultItem`，`:179` 用 `item.name`/`item.hint`） | 低（不变） | 命中（报告写 `:175`，实际赋值在 `:175`、notice 在 `:179`，不影响结论） |
| WEB-16 | 保留 | `SettingsView.vue:216`、`StockPanel.vue:117/189/220`、`FederationPanel.vue:160`、`TeamPanel.vue:105` | 低（不变） | **六处逐行打开确认全是模板文本节点**（不是注释），界面上会真的显示 `**` |
| WEB-17 | 保留 | `StatusCard.vue:46/56/61`（另 `:78`）、`InventoryGrid.vue:56`、`TerrainView.vue:14` | 低（不变） | 单层可选链命中；`script` 侧已改 `g.value?.health`、模板未改 ⇒ "修法只落一半"成立 |
| WEB-18 | 保留 | `diag.ts:175`（`lastError` 直写）、`:227`（只在 `clearEvents` 清）；`DebugView.vue:35-43`（`copy` 无 catch）、`:94`（模板里 `eventDetail(e)`） | 低（不变） | 命中；"工具条红字不复位 + 每行每帧重算"成立 |
| WEB-19 | 保留 | `App.vue:81-85`（横幅无 `role`/`aria-live`）；`SettingsView.vue:610-626`；`InventoryGrid.vue:47-52` | 低（不变） | 命中；"二次确认弹窗无 `role="dialog"`/焦点捕获是实质问题"的判断成立 |
| WEB-20 | 保留 | `diag.ts:190`（`console.warn`）、`TerrainCanvas.vue:79`、`:90`（`_cap` 私有字段） | 低（不变） | 三处命中；`console.` 在 `web/src` 仅此一处的反证也复核通过 |
| **WEB-21** | **剔除（误报）** | 事实：`mindcraft/src/mindcraft/mindserver.js:1744-1761` | —（不成立） | **服务端确实设置了 CSP**：`:1748-1760` `res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'")`，同处还有 `X-Content-Type-Options`/`X-Frame-Options: DENY`/`Referrer-Policy`（`:1745-1747`）。原报告的 grep 只扫了 `server web` 两个目录，**没扫 `mindcraft/src`**，于是得出"宿主机侧没有任何地方设置 CSP"。残余可保留的一点是 `script-src` 含 `'unsafe-inline'`（`:1750-1757` 写明是为兼容 `public/index.html` 的内联 `onclick`，属**已记录取舍**），若要做可写成独立小项，但不是"无 CSP"，故整条剔除 |

---

## 5. ops.md（20 条）—— 16 保留 / 2 修正 / 1 校准 / 1 剔除

| ID | 结论 | 正确行号 | 校准后严重度 | 理由 |
|---|---|---|---|---|
| OPS-01 | 保留（补一条部分缓解） | `compose-smoke.ps1:96` ✓；`:583-609`（world_id/板计数前后比对）✓；`docker-compose.yml:32,34` ✓；**`:390`**（8080 被占 ⇒ `Write-Skip`） | 高（不变） | 主线成立：烟测确用真实 `docker-compose.yml`，而它把 `./bots` 与 `../server/world` 以 rw 挂入；发现手段是"重启前后比 sha256/计数"，属事后。**补充缓解事实**：`:390` 在宿主 8080 被占（=面板在跑）时会 SKIP 而不是跑，所以"面板+服务端一起在跑"这一最常见组合其实被挡住了；残余风险收窄为「**Minecraft 服务端在跑但面板已停**」（手工 `start.bat` 起服、或用 stop-panel 只停了面板的场景）——此时 8080 空闲，容器会与真服务端并发写同一份 `server/world` 与 `board.sqlite`。按"后果=唯一生产存档被静默损坏 / world_id 重置"仍维持高 |
| OPS-02 | 保留，**降级** | `docker-compose.yml:49`（`ghcr.io/viaversion/viaproxy:latest`）✓ | 中 → **低** | 事实成立（tag 漂移、不可复现）。但该服务在 `profiles: [viaproxy]`（`:56-57`）下才启动、属可选组件，且 r10 已记录"viaproxy profile 未验证/未使用"。影响面是"未来某天要连不支持版本时不可复现"，按低处理 |
| OPS-03 | 保留 | `docker-compose.yml:48-59`（`:49-51` 镜像 + rw 挂载；无 `user`/`read_only`/`cap_drop`/`mem_limit`/`restart`）✓ | 中（不变） | 逐行核对通过：整段确无最小权限约束，`./services/viaproxy` 为宿主可写目录 |
| OPS-04 | 保留 | `docker-compose.yml:1-59` 全文（无 `restart:`、无 `logging:`、无 compose 级 `healthcheck`）；`Dockerfile:120-121` | 中（不变） | 全文核对确认；`HEALTHCHECK` 仅存在于 Dockerfile（镜像层），compose 未用其做依赖判据，与报告一致 |
| OPS-05 | 保留 | `lib/backup_config.ps1:76-80`（`:78` 允许 `0-365`）；`backup-world.ps1:1077`（`if ($Keep -gt 0)`） | 中（不变） | 两处命中，"配置说 0、代码当不清理"的语义反转成立（当前 `config/backup.json` 是 `keep:7`，故这是潜在而非现行；报告已如实这样写） |
| OPS-06 | 保留 | `backup-world.ps1:1082-1085`（`:1083` 先打日志、`:1084` `Remove-Item ... -ErrorAction SilentlyContinue`） | 中（不变） | 逐行命中；"日志说清理了、实际可能没删"的静默失败成立 |
| OPS-07 | **修正**（"回滚指引不成立"过强） | `harden-credentials-acl.ps1:24`、**`:25`**、`:158-165`（`:162`）、`:270` | 中（不变，但描述要改） | B 部分（`:162` 给目录 `Authenticated Users:(OI)(CI)RX`，token 每次启动重建则继承目录 ACE ⇒ 加固是时点快照）**完全成立**，且 r10 §4 真机踩到过 `.mindserver-token` DACL 被清空导致 `failed to xattr` 的同一现象，可作旁证。A 部分需改口径：`:24` 的 `/inheritance:e` 单用确实只会得到"继承 ∪ 显式"（比加固前更宽），但 `:25` 紧接着写了"再按需 `icacls <文件> /remove:g "Users" "Authenticated Users" 之类微调"，`:270` 的收尾提示则**只有** `/inheritance:e`（这条最危险）。准确表述应为「**指引不完整、且收尾提示只给了危险的那一半**」，而非"指引不成立" |
| OPS-08 | 保留（并入去重组 C） | `start-panel.ps1:320-328`（`:323` 调用 + `| Out-Null`、`:324` 只判 3、`:327`） | 中（不变） | 命中；`harden-credentials-acl.ps1` 的退出码语义（0/3/4/5/1，见 `:242`、`:265`、`:271`）与 `:324` 只认 3 的落差成立，"体检失败=隐形放行"的判断正确 |
| OPS-09 | 保留 | `harden-credentials-acl.ps1:245-266`（`:250` `ReadAllBytes`、`:251` `if ($bytes.Length -eq 0) { throw '读到了空文件' }`、`:263-265` exit 5） | 中（不变） | 逐行命中；而 `:264` 的文案正是"请用 icacls 恢复继承后重来" ⇒ "错误判据驱动危险回滚"成立 |
| OPS-10 | 保留 | `install-backup-task.ps1:59-81`（`:68-72` 轮询、`:71` `-ne 267009` 即 break、`:78` `$ok = (...) -and $grew`） | 中（不变） | 逐行命中；"break 早于任务真跑 ⇒ `$grew=false` ⇒ 报 FAIL"的竞态成立（`LastTaskResult` 可能仍是上一轮的 0） |
| OPS-11 | 保留 | `provision.ps1:415`（`Copy-Item -Force`）、`:428`（tmp 在 `%TEMP%`）、`:438`（`Move-Item` 跨卷）；校验点 `:432-436` | 中（不变） | 命中；跨卷 `Move-Item` 非原子、`-Force` 直接覆盖、落盘后无复验三点均成立 |
| OPS-12 | 保留 | `release.ps1:672-678`（`:672` 生成 `%TEMP%\t10-env-*.env`、`:674` 写 `MINDSERVER_TOKEN=$token`、`:678` `Set-Content`）、`:769`（finally 删除） | 中（不变） | 逐行命中；`finally` 覆盖不到 `Stop-Process -Force`/断电，明文 token 会残留。补充（原报告已提）：同一 token 还出现在 `docker run --env-file`（`:679-682`），可见面更大 |
| OPS-13 | 保留 | `compose-smoke.ps1:403`（tmp `.mjs` 路径）、`:632`（finally 清理） | 低（不变） | 命中；"写文件再执行"模式与仓库 `.dockerignore` 的谨慎程度不匹配的判断成立 |
| OPS-14 | 保留 | `restore-drill.ps1:251`（verdict 要求条数相符）、`:767-769`（`exitCode` 只看 `fail -gt 0`） | 低（不变） | 两处命中；`verdict=FAIL` 而 `exit 0` 的分叉是**潜在**缺陷（当前 15 条恒落），报告已如实标注 |
| OPS-15 | 保留 | `install-backup-task.ps1:142`（`"{0}\{1}" -f $env:USERDOMAIN, $env:USERNAME`） | 低（不变） | 命中；与 `harden-credentials-acl.ps1:43` 的 `WindowsIdentity::GetCurrent().Name` 口径不一致也确认 |
| OPS-16 | 保留 | `compat-lock.mjs:416`（`fs.writeFileSync(LOCK_PATH, ...)`） | 低（不变） | 命中；无 tmp+rename，`--verify` 遇半截文件会误报"解析失败"成立 |
| OPS-17 | 保留 | `lib/backup_config.ps1:117-123`（`:119-120` 追加，无轮转） | 低（不变） | 命中；`Get-ConsecutiveSkipCount` 用 `-Tail` 读它也确认（报告 `:128-138`） |
| **OPS-18** | **剔除（误报）** | 事实：`.gitignore:43` = `*.bak-*`（另 `:41 *.bak`、`:42 *.bak.*`） | —（不成立） | 报告称"`.gitignore` 无任何 `*.bak-*` 规则""未忽略的手工残留"，**与仓库事实相反**：`git check-ignore -v config/backup.json.bak-20261109123232` → 命中 `.gitignore:43:*.bak-*`（exit 0）；`git status --porcelain --ignored config/` → `!! config/backup.json.bak-20261109123232`（已忽略）。该文件确实未被跟踪（这部分对），但它**已被忽略**，不存在"`git add -A` 会把旧配置提交进去"的路径。剩余价值只剩"文件系统里有第二份 backup.json，建议顺手删"，属卫生问题而非缺陷，整条剔除 |
| OPS-19 | 保留 | `stop-panel.ps1:6`（`$ErrorActionPreference = 'Continue'`）、`:20`/`:50`（`Read-Host` 无 DryRun 守卫）、`:44`（**有**守卫）、`:139` | 低（不变） | 四处命中；`:44` 有 `if (-not $DryRun)` 而 `:20`/`:50` 没有，口径不一致成立。补充边界：`-DryRun` 分支在 `:54` 之后会先退出，所以 `:139` 只在"未加 -DryRun 的非交互环境"才阻塞——结论仍成立（计划任务/CI 里没人会加 DryRun 之前就卡住了） |
| OPS-20 | **修正**（行号偏 1 行） | `docker-compose.yml:28-34`；**`Dockerfile:117-118`**（`RUN chown -R node:node /app`、`USER node`） | 低（不变） | 实质成立（原生 Linux 宿主上 uid 1000 写 bind mount 的方案缺失，`docker-preflight.ps1` 只校验存在性）。原报告写 `Dockerfile:118-119`，实际 `chown` 在 `:117`、`USER node` 在 `:118` |

---

## 6. 被剔除项清单（2 条，含原因）

| ID | 原结论摘要 | 剔除原因（可复现的反证） |
|---|---|---|
| **WEB-21** | "面板没有 CSP，XSS 防护完全依赖'没有 v-html'这一人工约定"——称 `grep -rn "Content-Security-Policy" server web` 只命中 `web/node_modules/vite`，宿主机侧没有任何地方设置 CSP | **服务端一直在发 CSP**。`mindcraft/src/mindcraft/mindserver.js:1744-1761`：`app.use((req,res,next)=>{ res.setHeader('X-Content-Type-Options','nosniff'); res.setHeader('X-Frame-Options','DENY'); res.setHeader('Referrer-Policy','no-referrer'); res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'"); next(); })`。原报告的 grep 只扫了 `server` 与 `web` 两个路径，漏了 `mindcraft/src`，属**取证范围写错**导致的假结论。若仍想保留"加固建议"，只能写成"`script-src` 含 `'unsafe-inline'`（为兼容 `public/index.html` 的 15 个内联 `onclick`，`:1750-1757` 已记录取舍），可择机收紧"——那是**已记录的技术债**，不是"无 CSP" |
| **OPS-18** | "`config/backup.json.bak-20261109123232` 是未忽略的手工残留，`.gitignore` 无任何 `*.bak-*` 规则，`git add -A` 会把它提交" | **该文件已被忽略**。`.gitignore:39-43` 专门有一段"备份残留"规则：`:41 *.bak`、`:42 *.bak.*`、`:43 *.bak-*`；实测 `git check-ignore -v config/backup.json.bak-20261109123232` → `.gitignore:43:*.bak-*`（exit 0），`git status --porcelain --ignored config/` → `!! config/backup.json.bak-20261109123232`。既无入库风险，也就没有"两个真相"后果。剩余只有"删掉更干净"的卫生建议，不构成缺陷 |

---

## 7. 交叉核对 docs/audit-r6 ~ r10（回归 / 未落地 / 门禁盲区）

这一节的用途：把"本轮发现"与"历史声称已修"对上，避免下一轮再次被同一句注释误导。

| ID | 历史出处 | 历史声称 | 实测 | 判定 |
|---|---|---|---|---|
| **WEB-08**（+ PERF-06，同组 B） | `docs/audit-r6/fixes2/web.md:258`；缺陷原号 `docs/audit-r6/findings/web.md:164`（W13，`docs/audit-r6/00-缺陷报告.md:680` 第 92 项） | "**已修**。① `TerrainCanvas` 监听 `visibilitychange`：页面隐藏时停 rAF，回来时重启（`TerrainCanvas.vue:269-283` + `onBeforeUnmount` 反注册）" | `grep -rn "addEventListener\|visibilitychange" web/src` **全仓只命中 `TerrainCanvas.vue:353` 的那行 `removeEventListener`**；`onVisibility`（`:277-280`）与 `visible`（`:270`）确实在，但**没有任何注册点** ⇒ `visible` 恒 `true`、rAF 永续 | **回归 / 声称已修但未落地**。而且它是"看起来修过"的典型：代码里有 `visible` 判断、有反注册、有 `W13` 注释，**只有注册那一行没了**。这类回归最容易被下一轮审计直接跳过 |
| **WEB-02** | `docs/audit-r6/fixes2/web.md:197-210`（#65） | "在飞锁：`agentAction()` 用 `pendingActions[agent:event]` 拒绝重复点击…锁的释放有两条路：`agents-status` 到达、失败帧到达、或 15s 超时降级" | 现实现是"先 `await emitControl`（`:453`）→ 成功了才置锁（`:459`）→ **3s** 后删（`:461`）。即：在 ack 未回的 8 秒窗口内 `pendingActions[key]` 仍是 `undefined`，`if (...)` 恒假 | **回归 / 语义丢失**（不是"没做"而是"做错了位置"）。修的时候要把置位提回 `await` 之前，并恢复"失败/离线立即释放"的原语义，不要照抄 3s |
| **SEC-03**（+ OPS-08，同组 C） | `docs/audit-r6` 的 R6 #55（脚本注释自述，见 `harden-credentials-acl.ps1:46`）；`start-panel.ps1:320` 的注释也写着 `R6 #55` | 覆盖面已扩到 `config\*.json`（`$fileTargets` 里确实有，`:55`） | `$fileTargets` 声明了，但 `config/network.json` 实测仍是 `Authenticated Users:(I)(M)`、`AreAccessRulesProtected=False` ⇒ **声明了从未再 Apply 一次**；且门禁只认 `exit 3`、警告后继续启动 | **声明未落地**。这不是"脚本 bug"，是"改完目标清单没重跑 `-Apply`"的流程缺口，所以修法里必须包含"跑一次"与"体检失败要 block"两件事 |
| **OPS-19** | `docs/audit-r8/00-修复验收记录.md` P2 第 12 项（"stop-panel 复用 `node_toolchain.ps1` + 加 `-DryRun` 只读分支"） | 已加 `-DryRun` | `:44` 的 `Read-Host` 有 `if (-not $DryRun)` 守卫；`:20`、`:50` 的 `Read-Host` **没有**；`:139` 的收尾 `Read-Host` 也无守卫 | **修复不完整**（r8 只给一处加了守卫）。同类问题要一次改全，否则"加了 DryRun 仍会卡住" |
| **PERF-05** | `docs/audit-r5`/`r6` 证据日志里的 `PASS pruneFails 删除过期行 removed=1 left=1`（用例在 `mindcraft/tools/terrain3d_unit.mjs:69-78`） | 函数行为正确 | 函数确实正确，但**生产代码零调用**（`grep pruneFails` 全仓只有定义 + 单测） | **门禁盲区**：单测覆盖了"函数对不对"，没覆盖"有没有接线"。这类"有用例、没挂上"的项，门禁永远是绿的 |
| **CORE-02** | `docs/audit-r9/00-债务清理验收记录.md` / `r10` 的 `lint_hard` 指标（`tools/lint_hard.mjs:13` 注释："no-floating-promise → 必须是 0（第 11 条：39 条已清零）"） | `no-floating-promise = 0` | 该指标由 `eslint-plugin-no-floating-promise` 产出，只能识别**本文件内可静态解析**的 async 函数；`this.handleMessage(...)` / `this.actions.resumeAction()` 这类成员调用不在其判定范围 ⇒ 7 处裸调用与"指标 0"**并不矛盾** | **门禁盲区（不是回归）**：不要把"lint 绿"当成"没有裸 async 调用"。若要真堵，需另加一条 grep 断言（`core.md` 的修法 3 已经给了这条，建议采纳） |

**未发现"重复上报"**：r8/r9/r10 已修项中，`history.js` 原子写（r8 P1-2）、`action_manager` 启动票（BOT-002）、`conversation` 的 `_resumeSelfPrompter().catch`（T32）、`TerrainCanvas` 的 three 资源 `dispose`（WEB-004/005）、`config-patch` 共享引用（r8 P2-8）、`identity-receipt` 双判据（r8 P2-9）、`state-freshness` 的 `sampledAt`（r8 P2-10）在本轮**均仍在位**，没有被当成新缺陷重复上报。唯一"看起来像重复"的是 PERF-08 与 r8 P1-2：前者讲"序列化次数/频率"，后者讲"写入原子性"，**不重复**（`history.js:378-387` 的 tmp+rename 仍在）。

---

## 8. 复核过程中另外发现的两条（原报告未列，供下轮接线）

只为完整起见记录，不改动任何源码；两条都不构成本轮新增高危。

1. **`ActionManager.resumeAction` 参数错位（低，潜在）**：`action_manager.js:71-73` 定义 `resumeAction(actionFn, timeout)`，却调用 `this._executeResume(actionFn, timeout)`，而 `_executeResume` 的签名是 `(actionLabel = null, actionFn = null, timeout = 10, stopReason)`（`:284`）。于是"传了参数"的调用会把**动作名参数变成函数、把函数位置变成 timeout**（`:285` 的 `new_resume` 判定因此失真）。当前唯一调用点 `agent.js:1135` 是**无参**调用（走"恢复上一次 `resume_func`"分支，行为正确），所以现在不可达；但一旦有人按签名传 `(fn, 5000)`，会静默跑错。建议把 `:72` 改成 `this._executeResume(null, actionFn, timeout)`，或给 `resumeAction` 单独写签名。
2. **ACL 上存在未登记主体 `S-1-4-48068235-1068318981`（环境性）**：`icacls config` / `icacls config/network.json` 可见 `S-1-4-...:(I)(O I)(CI)(W,D,DC)`，`mindcraft/` 上没有。它与 SEC-11 的 `Low Mandatory Level` 标签同时出现，形态最像**会话沙箱/工具链**留下的（既不是仓库配置，也不由任何脚本写入）。它对 SEC-01/SEC-03 的影响是：除 `Authenticated Users:(M)` 外，**还有第二个未登记主体能写 `config/`**；建议在 `harden-credentials-acl.ps1` 的体检里把"未知 SID"也报出来（现在 `Get-Verdict` 只看主体名白名单，未知 SID 会被算作"过宽"从而 exit 3，方向是对的，但报告没解释来源）。

---

## 9. 复核方法与局限

**做法**

1. 每条 `file:line` 都用行号切片打开 ±20 行上下文比对（`awk 'NR>=s&&NR<=e'`），不信注释、只看代码；行号有偏差的按实际更正并在表里给出。
2. 对"某处**没有**某样东西"的负面结论（`addEventListener`、`pruneFails` 调用者、`_dirty` 读取点、`unhandledRejection`、`Content-Security-Policy`、`*.bak-*` 忽略规则）一律用全仓 `grep -rn` 或 `git check-ignore` **反证**——本轮的 2 条误报（WEB-21、OPS-18）正是这样抓出来的。
3. 可测量项直接实测（只读）：`icacls` 逐目录查 DACL、`rcon.password` 长度、`git check-ignore`/`git status --ignored`。
4. 历史交叉核对读了 `docs/audit-r8`、`r9`、`r10` 的验收记录全文，以及 `docs/audit-r6/findings/web.md`、`fixes2/web.md` 的对应条目；对"声称已修"的项回代码验证是否真在位。

**局限（如实说明）**

1. **未运行任何程序**：性能类结论（阻塞时长、内存放大倍数）仍建立在静态推理上，本轮只核对"代码确实这样写"，**没有实测数字**；PERF-10 的降级理由正因如此（缺实测）。
2. **未做写操作**：所有"修法是否有效"未验证（不能改源码），只能验证"问题是否存在"。
3. **扫描深度**：84 条均核对了**行号与关键结论**，但对每条的"影响量级估算"只做了抽查（例如 PERF-02 的 20 万次 `blockAt` 是算术核验，不是实测）。
4. **环境耦合**：ACL 类结论（SEC-01/03/11、OPS-07/09）测的是**本机当前状态**，且本机 ACL 明显被会话沙箱影响（见 §8.2），换机/换会话重测可能不同；这类结论的"代码缺陷"部分（脚本覆盖面、退出码判据）与"环境状态"部分要分开看——前者可修，后者只是现象。

---

*本轮只读：仅新增本文件 `docs/audit-r11/verify.md`；未改动任何源码、配置或系统状态，未执行 `-Apply` / `-Verify` / provision / release / backup / install-backup-task / deny-rcon / restore-drill / compose-smoke 中的任何一个。*

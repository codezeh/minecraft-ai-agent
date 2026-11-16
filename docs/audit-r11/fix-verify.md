# r11 修复独立复核（t13）· 逐条四态验收

- **复核对象**：`docs/audit-r11/00-全局扫描报告.md` 的 79 个独立根因（78 项代码/配置修复 + 1 项环境核对 SEC-11）。
- **复核方式**：**审计式验收**，不是重写。逐条打开报告点名的 `file:line` 与周边上下文，只看代码不认注释；再用测试/静态检查做反证。
- **约束遵守**：全程只读源码，**未改动任何人的修复**；唯一写入是本文件。未运行 `-Apply` / backup / provision / release / compose-smoke / restore-drill / install-backup-task。
- **复核时间**：2026-11-15 20:03–20:25。
- **工作树基线**：根仓 45 改 + 5 新增（未跟踪）；`mindcraft/` 子仓 30 改（不含产物）+ `web-dist/` 32 项增删。`git log` 仍是 r10 的 `4fe830e`（无人 commit — 与禁令一致）。

> ## ⚠ 后续变更提示（r13，2026-11-16）—— 读 §2/§7/§10 前先看这里
>
> 本文是 **t13（r11 收口时点）的复核**，之后经过 r12/r13 两轮。**有一组结论已被后续决策推翻**：
> 用户决定「**启动路径零门禁**」，`start-panel.ps1` 里的 **ACL 门禁（含 `-AllowUnprotectedAcl`）与
> RCON 门禁（含 `-AllowUnprotectedRcon`）都已删除/降级为提示**。
>
> | 本文位置 | 当时结论 | **现在** |
> |---|---|---|
> | §2 SEC-03 行 ④、§7 SEC-03 行 ② | 「体检升级为**门禁 `exit 1`** + 对称逃生门」 | **该门禁已整段删除**（r12 删、r13 复核定稿）。`harden` 侧改动全部保留 |
> | §2 OPS-08 行 | 「`:344-390` 非 0 退出码分类处理 + `-AllowUnprotectedAcl`」 | **同上，分类 switch 随门禁删除** |
> | §10 第 8 条、§10.2 | 「`-Apply` 后 ACL 形态仍无证据」「**仍然只能靠你亲手做的是第 8 条（`-Apply`）**」 | **`-Apply` 现在是可选项，不跑也能启动**（不是"待你执行的前置"）。上一格"仍无证据"依然成立，但**它已经不是待办** |
> | §9.1 SEC-05 行 | 「未加 `exit 5` 有明确理由（退出码契约是四种结论，**`start-panel` 门禁按它判**）」 | 门禁已删；**但 `deny-rcon` 自己的退出码契约未变**（`-Verify` 调用方与回归断言仍依赖 0/1/2/3/4）⇒ 这个理由**仍然成立**，只是"谁在按它判"变了 |
>
> **当前事实**：`fix-00-修复台账.md` §9（r13：启动路径零门禁）。
> **本轮的独立复核与全量证据**：本文 **§13（r13 复核）**。

---

## 0. 结论速览

| 四态 | 条数 | 占比 |
|---|---:|---:|
| 已修 | **77** | 97.5% |
| 部分修 | **2** | 2.5% |
| 未修 | **0** | 0 |
| 无法验证（结论存疑） | **0** | 0 |
| **合计（去重后独立根因）** | **79** | 100% |

- **没有发现"只改注释/只改一半"的假修复**。本轮 4 条历史回归项（WEB-08/PERF-06、WEB-02、SEC-03、OPS-19）**全部真实落地**，且都能用一条 grep 反证（见 §4）。
- **2 条部分修**：`SEC-05`（报告要求的 `-Verify` 第 5 项 `exit 5` 断言未加，实现方给了理由）、`CORE-11`（根因 `task_id` 已修，但面板 `present` 仍恒 `true`，`type`/`startedAt` 未加）。
- **5 条已修但留明确残余**（不算缺陷，报告本身把对应步骤列为"可选/长线"）：PERF-01（仍 base64 线协议）、PERF-11（未做并行压缩/分卷）、CORE-02（第 8 处裸调用 `modes.js:588` 未改，靠进程网兜住）、SEC-04（用"口令抹空"替代 `<REDACTED>` 字面）、SEC-01（`server\plugins` 的 Deny 为显式开关、默认关）。
- **回归面**：`ops-regression 195/0`、`acl-regression 27/0/1skip`、`compat-lock-unit 11/11`、`unit_all 165/165（5 跳过）`、`compose-gate PASS`、`vue-tsc` 干净、`eslint` 干净、`node --check` 全过、29 个 `.ps1` 解析全过、`docker compose config` 三套全 exit 0。
- **我审出的新风险 9 条**（均为低/中低，无一条需要回滚修复），见 §6。

> 口径说明：报告原始有 82 个 ID，其中 3 组同根因合并（PERF-03→PERF-02、PERF-06→WEB-08、OPS-08→SEC-03）。下表**仍逐 ID 列出 82 行**便于对照原报告，合并项标注「并入」并计入其宿主条目的四态，统计按 79 个独立根因计。

---

## 1. 执行的验证命令与原样结果

> 环境：Windows，仓库 `E:\我的世界ai`；Node `v24.16.0`；npm/npx `11.13.0`。**Windows PATH 上没有 docker**（`docker: command not found`；`C:\Program Files\Docker` 不存在），compose 校验走 **WSL 内的 `/usr/bin/docker`**（`wsl.exe -e bash -lc 'cd /mnt/e/我的世界ai/mindcraft && ...'`）。

### 1.1 语法与静态检查

| # | 命令 | 结果 |
|---|---|---|
| 1 | `node --check` 遍历两仓全部改动的 `.js`/`.mjs`（mindcraft 23 个源文件 + tools 3 个 + 根仓 scripts/compat-lock.mjs、web/src/api/ack-core.mjs） | **fails=0**（mindcraft fails=0，total fails=0） |
| 2 | `cd mindcraft && npx eslint <23 个改动源文件>` | `COUNT: 23` / `eslint_rc=0`（无输出=干净） |
| 3 | `cd web && npm run typecheck`（= `vue-tsc --noEmit`） | 干净，无诊断输出，exit 0 |
| 4 | PS 5.1 `[Parser]::ParseFile` 遍历 `scripts/**/*.ps1`（29 个） | `TOTAL=29 PARSE_BAD=0`；13 个改动脚本 BOM 全为 `True`（`ef bb bf`） |
| 5 | BOM 反查 | 仅 `lib/node_toolchain.ps1`、`lib/rcon_exposure.ps1` 无 BOM —— **两者本轮均未被改动**，属既有状态，非本次回归 |

<details><summary>命令 4 的完整输出（截取）</summary>

```
backup-world.ps1 bom=True        compose-smoke.ps1 bom=True
deny-rcon-25575-in.ps1 bom=True  docker-preflight.ps1 bom=True
harden-credentials-acl.ps1 bom=True  install-backup-task.ps1 bom=True
provision.ps1 bom=True           release.ps1 bom=True
restore-drill.ps1 bom=True       start-panel.ps1 bom=True
stop-panel.ps1 bom=True          verify-world-backup.ps1 bom=True
backup_config.ps1 bom=True       node_toolchain.ps1 bom=False（未改动）
rcon_exposure.ps1 bom=False（未改动）                    …
TOTAL=29 PARSE_BAD=0
```
</details>

### 1.2 compose 校验（OPS-01/02/03/04/20 的关键证据）

```text
# 只给基础文件
$ docker compose -f docker-compose.yml config
error while interpolating services.mindcraft.environment.MINDSERVER_TOKEN:
  required variable MINDSERVER_TOKEN is missing a value（脚本自带的报错文案）
⇒ 反证：token 是**必填**的，不会静默用空值起来

# 带 dummy token + viaproxy profile
$ export MINDSERVER_TOKEN=dummyverifytoken && docker compose --profile viaproxy -f docker-compose.yml config
via_rc=0
 48:    restart: unless-stopped
 78:    cap_drop:
 80:    cpus: 1
 84:    image: ghcr.io/viaversion/viaproxy@sha256:d13530d27b1556fcbef4085fc90fb3295a32afa2a19251804982a084c4b30c87
 88:        max-file: "3"
 89:        max-size: 10m
 90:    mem_limit: "805306368"
 99:    read_only: true
100:    restart: unless-stopped
102:      - no-new-privileges:true
104:    tmpfs:
107:    user: 1000:1000

# 基础 + 烟测覆盖（OPS-01）
$ export SMOKE_ID=abc12345 && docker compose -f docker-compose.yml -f docker-compose.smoke.yml config
smoke_rc=0
65-      - type: bind
66-        source: /mnt/e/我的世界ai/mindcraft/tmp/smoke-abc12345/bots
67:        target: /app/bots
70-      - type: bind
71-        source: /mnt/e/我的世界ai/mindcraft/tmp/smoke-abc12345/world
72:        target: /app/world
--- 生产路径命中数 ---
$ grep -c "server/world\|mindcraft/bots" /tmp/smoke.yml
0
```

### 1.3 测试套件（回归反证）

| 套件 | 结果 |
|---|---|
| `node scripts/tests/ops-regression.mjs` | **ALL PASS: 195 passed, 0 failed** |
| `node scripts/tests/acl-regression.mjs` | **ALL PASS: 27 passed, 0 failed, 1 skipped** |
| `node scripts/tests/compat-lock-unit.mjs` | **PASS 11 项全部通过** |
| `node scripts/compose-gate.mjs` | **PASS** —— "每个 service 的 environment 至多一处（mindcraft 必须恰好一处）、mindcraft 变量完整（SETTINGS_JSON, MIND_SERVER_HOST, MINDSERVER_TOKEN, MC_WORLD_DIR）" |
| `cd mindcraft && node tools/unit_all.mjs` | **165/165 个脚本通过，5 个跳过**（跳过的均为"需要真机数据/测试服"） |
| `cd mindcraft && npm ls mineflayer --all` | 树中 `mineflayer@4.39.0` 命中 9 次、**无任何其它版本**（overrides 生效，SEC-10） |

> 说明：`unit_all` 尾部会打印"blockAt 覆盖：完全裸奔 7 处"的统计，那是**测试用例自身的形状守卫覆盖率**（既有门禁输出），不是本轮改动引入的红灯；本次 `165/165` 说明没有新增失败。

---

## 2. 逐条四态表 · 安全（11 条）

| ID | 报告位置 | 修复落点（代码事实） | 四态 | 备注 / 残余 |
|---|---|---|---|---|
| **SEC-01** | `harden-credentials-acl.ps1:57`、`:189` | `:79` `$dirTargets = @('mindcraft','server','server\plugins','config','backups','logs','web','scripts')`（8 个，含 `server`、`server\plugins`）；`:42-46` 目录"去写保读"已是**默认行为**（开关仅为兼容旧命令行保留）；`:49-53` + `:340` `server\plugins` 追加 Deny 写/删（`-DenyPluginsWrite`，默认**关**，理由写在注释：Deny 优先级最高会让运营者自己投不进 jar） | 已修 | `server/plugins` 的 Deny 是**显式开关**而非默认——与报告"另加 Deny 作为纵深"的口径一致（报告未要求默认开），但"默认不设 Deny"这点必须让运维知道 |
| **SEC-02** | `server.properties:38,54,64`；`config/network.json:9` | `config/network.json` `servers.main.bind: "all"` → **`"localhost"`**（diff 可见，并新增 `_为什么绑 localhost（…勿改回 all）` 与改写 `_剩余风险`）；`server/server.properties:54 server-ip=127.0.0.1`；`server/server.properties.example:59` 同步为 `127.0.0.1` + 5 行真源说明；`scripts/provision.ps1` 新增第 4 步 `Invoke-Sec02BindConvergence`（跑 `node mindcraft/tools/server-net.mjs apply` → `show` 回读） | 已修（方案 A） | **未做渗透验证**（需第二台机）：只证明了"配置已收敛"，没证明"同网段真的连不上"。这属于报告 §5.1 明确未覆盖项 |
| **SEC-03**（并入去重组 C） | `start-panel.ps1:320-328`；`harden:47-56` | ① `harden:64-75` `$fileTargets` 现含 `config\*.json` **+ `config\*.yml` + `config\*.yaml`**；② 通配展开在 `:220-227`，`-Apply` 走 `Set-Acl`/`icacls`，即**真在 Apply 范围内**；③ `:102-121` 新增"目标 DACL 与父目录完全一致 ⇒ 很可能声明了但从未 -Apply"的判定——正对"声明了从未落地"这个根因；④ `start-panel:324-390` 体检升级为**门禁**：非 0 一律 `exit 1` + 对称逃生门 `-AllowUnprotectedAcl`，且明确在 spawn/构建之前 | 已修 | 报告"一次性跑 `-Apply`"属**运行期动作**，本轮禁令下未跑——代码侧已就绪，机器上当前 ACL 状态仍需运维执行一次 |
| **SEC-04** | `backup-world.ps1:81,181,1033`；`config/backup.json:11` | `backup-world.ps1:181-215` 三路判定：`-IncludeSecrets` 是**唯一**明文通道（`:192-195`）；`-ExcludeSecrets:$false` 直接 `FAIL … exit 1`（`:187-190`）；**配置文件只准更严**——`config/backup.json` 的 `excludeSecrets:false` 置 `secretsRelaxRequested`（`lib/backup_config.ps1:55`）后此处 `Write-Fail … exit 1`（`:205-213`）。脱敏落点：`:936-946` 把 `rcon.password=` 抹空后入包，`:1187` manifest 记 `secretNote` | 已修 | 报告写"一律 `<REDACTED>`"，实现是**抹空口令值**（`rcon.password=`）而非写字面量 —— 保密效果等价且更利于恢复，判为等效实现。**已反证无调用方破坏**：仓内没有任何脚本传 `-ExcludeSecrets:$false`（定时任务走 `-FromConfig`） |
| **SEC-05** | `server.properties:14,46,47,54`；`deny-rcon-25575-in.ps1:12` | 头注释 `:14-22` 删掉"已轮换为 48 位"的**假断言**，改为可自证表述；新增 `Get-RconPasswordAudit`（`:68-110`，只读长度、**绝不打印口令**、按 16/48 分档，<16 才告警），在 `-Verify`（`:268`）与安装后（`:393`）两处调用并打印"实测 N 个字符"。`$ErrorActionPreference='Stop'`（`:326`） | **部分修** | **未做**：报告要求的"`-Verify` 增加口令长度 ≥48"第 5 项断言（`exit 5`）"。实现方在 `:64-67` 明确写了理由：本脚本退出码契约是 0/1/2/3/4 四态、且 `start-panel` 的门禁按这四态判，混入"口令强弱"会让门禁误判 —— 理由成立，但与报告修法**不一致**，故记部分修。另"真轮换口令"是运行期操作（改值+重启），未做（实现方也如实交代） |
| **SEC-06** | `mindserver.js:2716`；`conversation.js:196` | `:1129-1136` `sanitizeChatRelayPayload`：只投影 `message`/`start`/`end`，未知键进 `dropped`；转发点 `:3078-3083` 用净化后的 `clean` 且对 `dropped` 打 warn。`conversation.js` **一行未改**（白名单在入口，下游天然看不到未知键） | 已修 | 服务端入口白名单比"改下游"更稳；`conversation.js` 未改不构成缺陷 |
| **SEC-07** | `web/src/api/ack-core.mjs:97-99`；`socket.ts:166,188-213` | 服务端：`mindserver.js:904` `IDEMPOTENT_ACK_TTL_MS=5min`、`:906` `IDEMPOTENT_ACK_MAX=1000`、`:922` `sweepIdempotentAcks`（60s unref 周期清扫）、`:959-973` `rememberIdempotentAck`（先真清扫再 LRU 淘汰最旧）、`:998-1024` `parseControlArgs`（**倒数第二个参数**是带 `requestId` 的对象才认幂等，否则老形状）、`:1053-1078` 命中只回放/未命中执行后补 `requestId`。客户端：`ack-core.mjs:64` `makeRequestId`（`crypto.randomUUID()`）、`:135` `wireArgs = [...args, { requestId }]`、`socket.ts:13/192` | 已修 | 台账已如实写明"幂等不跨进程重启、`requestId` 未做归属校验"——非缺陷，是约定的边界 |
| **SEC-08** | `auth_gate.js:301`；`mindserver.js:1904-1906,1924,1977,1982-1985` | `auth_gate.js:330` `MC_VERSION_RE = /^\d{1,2}\.\d{1,2}(\.\d{1,2})?$/`、`:340-345` `isUsableMinecraftVersion`（**唯一真值**，`auto` 放行）、`:358-371` `sanitizeAgentSettings` 值级过滤走**同一条 `dropped` 路径**；`mindserver.js:2325-2336` assets 解析用同一判定，非法则 warn 并回退 `candidates.push('1.21.8')` | 已修 | 单一实现、两处消费，不会漂 |
| **SEC-09** | `agent/speak.js:193,201` | `:3` `import { randomUUID }`；`:199` `tts_${randomUUID()}.mp3`；`:200` `writeFile(..., { flag: 'wx' })`（已存在即失败，杜绝互相覆盖） | 已修 | — |
| **SEC-10** | `package-lock.json:3761-3790` | `package.json` `overrides` 新增 `"mineflayer-utils": { "mineflayer": "$mineflayer" }` + 一段 `//overrides-note` 说明根因；lock 与树同步（-41 行纯删除）；`npm ls mineflayer --all` **只剩 4.39.0** | 已修 | — |
| **SEC-11** | （环境核对项，不入修复清单） | 无代码改动。`docs/audit-r11/fix-net.md:191` 起给出 5 层证据链：`config/` 三项均带 `(I)` 继承 → 注入点在**仓库根**（显式）→ `E:\` 干净（`grep -c "S-1-4\|Mandatory Label" = 0`）→ `S-1-4-…` 是 `SECURITY_NON_UNIQUE_AUTHORITY` 且 `Translate(NTAccount)` 抛错 → 本机存在 `CodexSandboxOffline/Online` 账户与 `CodexSandboxUsers` 组，新建临时目录同样带该 ACE。结论：**agent 沙箱环境产物，不改** | 已修（环境核对完成） | 这 1 项本来就是"核对并给结论"，不是"改代码"；结论与报告 §5.1 的"ACL 结论不可移植"警告一致 |

---

## 3. 逐条四态表 · 性能（15 条）

| ID | 报告位置 | 修复落点（代码事实） | 四态 | 备注 / 残余 |
|---|---|---|---|---|
| **PERF-01** | `mindserver_proxy.js:196-205,210-215,220-225,230-236,244,261-262` | 整段重写：`get-terrain` 走 `t3.surfGrid(mapDir,{...box,lod})`（`terrain3d.js:990-1065`）——**bbox 交 SQL 聚合**（`extentOf`）、**LOD 在 SQL 侧过滤**（`boxKept`）、**行数硬上限**（`maxRows=SURF_GRID_MAX_ROWS`，超则抬 LOD、抬到 8 还超就拒绝）、**按 x 切片 `boxPage.all()` 边读边写定长整型数组**、**每片 `await setImmediate` 让出主线程**；失败点改 `readFailsInBox`（bbox+LIMIT 3000+**有限 TTL**）；`:243-250` 注释给出实测对比（36 万行 +132MB→+31MB） | 已修 | 残余：**仍以 base64 传输**（`:267-268`），1.33× 放大与整串拷贝保留（改 `ArrayBuffer` 会动面板契约，未做）；仍跑在 agent 主线程（只是分片让出）。报告修法里的这两条属"可选加强"，不构成根因未修 |
| **PERF-02**（+PERF-03 合并） | `executor.js:42,63,65,900,1018,1058-1060,1077,1092`；`terrain3d.js:346,358-359` | `executor.js:30-33` 执行层**只用增量扫描**；`:59` `const SCAN_R = SCAN_MAX_RADIUS`（**唯一口径**，不再 36/32 漂移）；调用点 `:1062`/`:1134` `scanSphereIncremental`（`terrain3d.js:743+`，按列老化 `SCAN_REFRESH_ROUNDS`、分批让出）；`colAge` 用**列整数键** | 已修 | 旧 `scanSphere`（同步一次性）仍被 `map_query.js:55`、`skills.js:5806` 用于**单次非热路径**查询，非 walkTo 热路径，可接受 |
| **PERF-03** | 见 PERF-02 | 同上 + `terrain3d.js:159-161` `COLUMN_CACHE_MS=1500`/`COLUMN_CACHE_MAX=2048`、`:890-905` `columnSurfacesCached`、`:872` `invalidateColumnCache` 在写路径**精确失效**（`:661`、`:1106`、`:1130`、`:1254`、`:1267`）；`surf` 面集不再用字符串键 Map | 并入 PERF-02（已修） | — |
| **PERF-04** | `executor.js:440`；`query_safe.js:225,234-235` | `executor.js:458-470` **整个 execStep 只查一次该列**并把数组传给 `fallRisk`；`query_safe.js:236-241` `opts.column` 复用，缺省走 `columnSurfacesCached`（1.5s TTL，语义与直查一致） | 已修 | — |
| **PERF-05** | `terrain3d.js:711,627-630,641-652`；`proxy:244` | **生产接线成立**（这是报告点名的"门禁永远绿"盲区，重点核）：`terrain3d.js:1291` `pruneFails`（SQL `DELETE … WHERE last_at < ?` + 超 `FAIL_MAX_ROWS` 再 `failTrim` + 删后 `invalidateFailCache`）、`:1326-1355` `startFailPruner`（`setInterval` + **`unref`** + 幂等 stop）；`proxy:507-515` `_startFailPruner`（传 `mapDirOf(bot)` getter，bot 未就绪则跳过）、**`:386` 真调用**、`:594` 停止；`readFails` 默认 TTL 改有限值（`:1161`） | 已修 | 反证"不是死接线"：`_startFailPruner` 有真实调用点（`:386`，在连接/初始化路径内）与停止点（`:594`） |
| **PERF-06** | `TerrainCanvas.vue:269-280,352-353,79-90,55-59` | 与 WEB-08 同一处一次改完：注册/反注册成对（`:459`/`:479`）、相机 `change` 驱动（`:466`/`:480`）、**新增 `web/src/api/render-loop.ts`** 脏标记按需渲染（`requestRender()` 幂等）、`onBeforeUnmount` 里 `renderLoop.stop()`（`:484`）、实例重建改**分帧**（`rebuildToken`/`rebuildPending`） | 已修 | — |
| **PERF-07** | `agent.js:1150-1154`；`heartbeat_loop.js:35-43,49-61` | `heartbeat_loop.js:52-95`：连续失败计数（成功归零）、退出条件 `while (iterations < maxIterations && !shouldStop())`、阈值 `maxConsecutiveFailures` 到点**主动停**、同消息告警按 `warnRepeatMs` 限流；**生产真的传了**：`agent.js:1351-1370` `shouldStop: () => this._shuttingDown === true` + `maxConsecutiveFailures: 30` + `warnRepeatMs: 10000` | 已修 | 报告要求的 `!bot.entity` 未并入 `shouldStop`，但"连续失败 30 拍停"覆盖了同一症状（bot 废了没人调 cleanKill） |
| **PERF-08** | `history.js:344-400,424-427`；`agent.js:790,929,1236` | `history.js:404-421` **只序列化一次**（复用 `_lastCappedJson` 给落盘）、去掉 `indent=2`（`:476-486` 紧凑 JSON）；`agent.js:73` `MEMORY_SAVE_DEBOUNCE_MS=500`、`:1470` `saveMemoryQuietly()` 合并窗口、`:1498` 真落盘 fire-and-forget、`:1511` `flushMemoryNow()`（`cleanKill` 路径**同步立即写**） | 已修 | 残余：合并窗口内被硬杀（SIGKILL/断电）最多丢 500ms 记忆；`cleanKill` 已同步 flush，属可接受权衡（注释写明） |
| **PERF-09** | `board_client.js:206-218` | 选择**实现消费侧**（而非删字段）：`board_client.js:45` `DIRTY_MAX=512` 上限兜底、`:119-136` "字段不全"语义说明、`refresh()`/`getAsync()` 成功后 **`delete` 该 id** | 已修 | 报告给的是"二选一"，实现方选了更保守的一支并写明理由（删字段会让镜像"看起来总是完整"，更危险） |
| **PERF-10** | `outcome.js:18-20`；`action_manager.js:518-536` | `outcome.js:39` `MAX_LOG_CHARS = 64*1024`、`:80+` 写入侧截断（头 1/4 + 尾 3/4，保留"干什么"与"最新现场"） | 已修 | 报告说"需先补打点证实量级"——实现方未做打点，直接加了上限；这是**更安全的方向**（无界→有界），不算违背 |
| **PERF-11** | `backup-world.ps1:923,1006`；`verify-world-backup.ps1:267,447` | 哈希"算一次、用两处"：`backup-world.ps1:474-587` 在**写 zip 那一趟**顺带算（`Copy-StreamHashed` → `ReplaceHashes` + `SampleHashes` 入 manifest，最多 3 条且"每次算出来都一样"）；`verify-world-backup.ps1:311-316` 默认**跳过整包 SHA256**、`:415-435` 改比 `sampleHashes`、旧备份无 `sampleHashes` **自动回退整包校验**、`-Deep` 回到逐字节 | 已修 | 残余：报告并列的"压缩改 `tar.exe` 或分卷并行"**未做**（跨文件 zip 契约改动），实现方在台账列为"未做项" |
| **PERF-12** | `agents.ts:300`；`world.ts:470`；`IdentityPanel.vue:287`；`ChatStream.vue:116` | 新增 `web/src/stores/clock.ts`（全站**唯一** 1 Hz 定时器、`acquireClock` 引用计数）；`agents.ts:342-347` 改为 `watch(() => clock.now)`；`world.ts:807` 转出同一份；`IdentityPanel.vue:24/53` 改用共享 clock；`ChatStream.vue:118-127` 日志行 `display:none` → **`v-if`**（根本不渲染）；聊天上限 `agents.ts:153` `chat.slice(-200)` | 已修 | 未上虚拟滚动（报告说"窗口化**或**上限降到 200"，选了后者） |
| **PERF-13** | `terrain_view.js:48-53,66-73`；`skills.js:5818` | `terrain_view.js:46-61` 重写为**一次遍历行 + 一次除法**（`Math.floor((x-originX)/cell)`）装箱，`Int16Array`/`Array` 定长，**取消 16384 次字符串键查表**；`:13-15` 说明为何仍用 `.all()`（实测比 `iterate()` 快 2 倍） | 已修 | 未改成"整数位运算键"而是"直接算下标"——更强的等价方案 |
| **PERF-14** | `history.js:133-135` | `history.js:158-162` `getHistory() { return this.turns.map((t) => ({ ...t })) }`（浅拷贝，仍为新对象） | 已修 | 注释说明若将来需要深隔离用 `structuredClone` |
| **PERF-15** | `mindserver.js:3245,3300-3308,3246-3247` | `:172-187` `stateFingerprintOf`（剔除 `sampledAt`、**保留 `sampleStale`**）；`:194-216` `broadcastStates` 指纹相同则跳过 + 10s 心跳（`STATE_BROADCAST_HEARTBEAT_MS`）+ **单订阅者 emit 抛错不再打断整轮**（`:206-213` try/catch）；`:219-221` `forceNextStateBroadcast`（新订阅者不等 1 秒） | 已修 | 残余：指纹是 JSON 串（`JSON.stringify`），每秒 O(agents) 序列化成本常量级 —— 台账已记为"指纹为 JSON 串"的权衡 |

---

## 4. 逐条四态表 · 核心逻辑（17 条）

| ID | 报告位置 | 修复落点（代码事实） | 四态 | 备注 / 残余 |
|---|---|---|---|---|
| **CORE-01** | `conversation.js:254-259,273-276`；`agent.js:658-668`；`commands/index.js:534-539` | 三处全补：`conversation.js:339` `if (this.activeConversation && …)`（判据本身一字未改，只加守卫，`:331` 无对应会话返回 `false`）；`:332-337` `end()` 单独 try/catch；`:366-378` `endAllConversations` **逐会话 try/catch**（失败进 `failed` 并继续）；`commands/index.js:563-581` `try/**catch**/finally`，错误经 `commandFailureLine()` 压成**一行**返回模型（`:460-472` 说明为何单行） | 已修 | 报告要求的"补成 try/catch/finally"已落地，且额外保证"模型看得懂、不空转重试" |
| **CORE-02** | `agent.js:473-474,592,1133-1136`；`conversation.js:106,124,383`；`proxy:138-144` | ① **7 处全接住**：`agent.js:582`（玩家发言）、`:732`（死亡提示）、`:1335`（idle 恢复动作）走 `guardTurn`；`conversation.js:92/151/175/491` 走 `_safeTurn`（`:51-55` 显式 `.catch`）；`proxy:191/408/437/515` 显式 `.catch`；② **进程后置兜底真的装上**：`agent.js:96-122` `installAgentCrashGuards`（unhandledRejection/uncaughtException，记栈不退出、可 `AGENT_EXIT_ON_UNCAUGHT=1` 严格化），`:130-133` **模块求值期**调用，且用 `_isAgentSubprocess()`（入口名 `init_agent.js`）避免把测试进程的拒绝糊掉 | 已修 | 残余：`modes.js:588` 还有**第 8 处**裸 `agent.handleMessage(...)`（`modes.js` 本轮未改、不在报告 7 处清单内），现由进程网兜住 —— 属"网"不是"根因修复"，记入 §6 |
| **CORE-03** | `mindcraft.js:63-69,72,74,80,99-110` | `mindcraft.js:34` `const pending_creates = new Set()`、`:85-108` 函数进入**同步段**先判占坑再 `pending_creates.add(requested_name)`（在任何 `await` 之前）、`:191-194` `finally` **无条件释放**（成功/失败/JSON 深拷贝抛错三条路）、`:335-338` 暴露只读快照给竞态用例 | 已修 | 占位集合与 `agent_processes` 分离（报告要求） |
| **CORE-04** | `main.js:42-43,46-47,64-65,67-69,70-71,73-75`；`history.js:287-290`；`prompter.js:766-767` | `main.js:6` 从 `utils/env_flags.js` 引入 `toInt/toBool/parseJsonEnv`；`:78-140` 全部覆盖项改类型化：端口 `toInt(…,1,65535)`、`MAX_MESSAGES toInt(…,1,1000)`、`NUM_EXAMPLES toInt(…,0,50)`、`LOG_ALL toBool`（白名单 `1/true/yes/on`，`:117` 未知值保持原值）；`env_flags.js:87+` 是统一实现 | 已修 | `LOG_ALL=false` 不再反向开启全量落盘 |
| **CORE-05** | `proxy:106-118` | `proxy:100-103` **不在握手处置 `connected=true`**，改 `this.registering = true`；`:112-116` 断线时 `registering=false` + 清重注册定时器；`:130-139` 重连成功后走 `_reregister()`；`:533-560` `_reregister()`：失败**退避重试**（`BASE * 2^(n-1)`，封顶 `REREGISTER_BACKOFF_MAX_MS`），超 `REREGISTER_MAX_ATTEMPTS` ⇒ `cleanKill` 交父进程重拉（"不假装成功"），重试期间 `connected` 保持 false；注册成功后才 `registering=false`（`:375` 附近） | 已修 | 看门狗在 `registering` 期间仍有效（报告要求的"中间态"已体现） |
| **CORE-06** | `proxy:271-279`；`mindserver.js:3281-3288` | 两侧都改：`proxy:275-283` 失败回 `callback({ ok:false, reason })`（不再是 `callback(null)`），`_replyFullState` 显式表达失败；`mindserver.js:3610+` `isFreshStateHit`（"有 ok **且**有 state 对象"）、`:3677-3700` 命中才 `last_state=…/sampleStale:false`，否则**沿用上一帧**并 `sampleStale: true`，再无上一帧才回 `{error}` | 已修 | — |
| **CORE-07** | `agent.js:1251-1262`；`tasks.js:478-489`；`task_end_policy.js:91-114` | `agent.js:290` `_taskEndApplied=false`、`:1566` 首判即返回（**幂等闩**）、`:1577` 置位；`/clear` 广播**搬出判定函数**到 `applyEndSideEffects()`（`:1570-1576`，在可能 killAll **之前**发）；`tasks.js` 同处删除 `isDone()` 里的副作用 | 已修 | **新风险（低）**：闩在 `history.add/save` 之前置位，若两者抛错则 `applyTaskEnd` 跳过且闩已消耗 ⇒ 该任务永不收场。见 §6-R1 |
| **CORE-08** | `conversation.js:93-131`；`agent.js:692,473-474` | `agent.js:833-861` 唯一的回合入口：内部回合撞忙 ⇒ **跳过这一拍**并记日志（`:843-847`）、外部来源 ⇒ **串行排队**（`:849-856` `_turnChain` 链，`.catch(()=>{})` 保证链不断）；`:863-875` `_runTurnExclusive` 用 `try/finally` 维护 `_turnBusy`；原 `handleMessage` 本体逐行搬进 `_handleMessageTurn` | 已修 | **新风险（中低）**：内部回合被丢 ⇒ 死亡提示/初始化提示可能丢一拍。见 §6-R2 |
| **CORE-09** | `prompter.js:149-155` | `prompter.js:150-175` 改**同步 try/catch**（写 `.tmp` 式落盘失败只 `console.warn` 不带走进程），并点名文件；第三参不再当回调、不再 `new Error(msg, err)` | 已修 | — |
| **CORE-10** | `proxy:349-366`；`history.js:64` | `proxy:475-500` `_memorySummary`：路径改 `` `${botsRootOf()}/${name}/memory.json` ``（与 `History` 同一根，`MC_BOTS_ROOT` 生效）、身份来源统一为 `agent.name`；字节改 `Buffer.byteLength(raw,'utf8')`（`:492`）；`history.js:422/461/491` 同口径 | 已修 | — |
| **CORE-11** | `proxy:337`；`tasks.js:408`；`agent.js:315` | `tasks.js:287` `this.task_id = task_data?.task_id ?? null`（**构造函数里赋值** ⇒ `resetHellsKitchenProgress` 不再是死代码，prompter 也能读到）；`proxy:339` `task: agent.task ? { present: true, name: agent.task.task_id \|\| null } : { present: false }` | **部分修** | 根因（`task_id` 从未赋值）**已修**；但 `agent.task` 在 `agent.js:420` **无条件创建**（`this.task = new Task(this, settings.task, taskStart)`，`data` 初值 `null` 见 `tasks.js:269`）⇒ `present` 仍**恒为 `true`**，报告要求的 `present: !!agent.task?.data` 与"顺带给出 `type`/`startedAt`"**未做**。面板仍会"有任务但不知是什么"（`name` 现在至少是真的了） |
| **CORE-12** | `mcserver.js:152-153,157-158,45`；`mindcraft.js:84-90` | `mcserver.js:186-215`：`const sv = String(serverVersion ?? '').trim()` + `sv === v \|\| (sv.startsWith(v) && sv.charAt(v.length) === '.')`（版本比较要求后一位是 `.`）；空版本显式抛**可读错误**并带 `code`，区分"AUTO 且探测失败 ⇒ 必须拒绝"与"用户显式指定 ⇒ 可继续"；MOTD 解析与吞错点按报告处理 | 已修 | — |
| **CORE-13** | `conversation.js:103-114` | `conversation.js:112` `MAX_WAIT_TIME_LIMIT = 5*60_000`；`:153-160` `this.wait_time_limit = Math.min(this.wait_time_limit * 2, MAX_WAIT_TIME_LIMIT)` | 已修 | — |
| **CORE-14** | `agent.js:923-926,975` | `agent.js:1114-1124` 会话分支改为 `this.routeResponse(source, res, { internal: is_internal })`，注释点明"同函数另三处都传了，只有这一处没传" | 已修 | — |
| **CORE-15** | `main.js:31,33-34,48-49,64-65,87-91` | `main.js:20-30` `parseJsonFile` 统一 try/catch 转人话（`JSON.parse` 不再在模块顶层裸奔）；`:57-71` `task_id` 不存在 ⇒ 显式错误并列出可选值（不再 `Cannot set properties of undefined`）；`:150-185` 逐 profile 单失败 `continue` 并汇总；`:182/207/218` 致命错误先 `Mindcraft.shutdownAndWait({exitAfter:false})` 再退；`:214-218` `startAll().catch` 兜底 | 已修 | `PROFILES` 只 parse 一次（`:90` 注释） |
| **CORE-16** | `mindserver.js:3270-3277` | `mindserver.js:3668-3673` 兜底定时器变量提到 `Promise.race` **外层**并 `unref`；`:3705-3713` **`finally` 里 `clearTimeout` 并置 null**（正常/兜底超时/中途抛错三条路都清） | 已修 | 报告要求的 `try{race}finally{clearTimeout}` 逐字落地 |
| **CORE-17** | `agent.js:548,553,558,568-569` | `agent.js:658-706`：入口 `const ent = this.bot?.entity; if (!ent?.position) { warn; return; }`（不做半套记录）；`death_pos` 立刻拷成 `{x,y,z}` **纯数字快照**；`:689` `landmarks.rememberSite(this.bot, death_pos, …)` 传快照；`:701` 距离用**另一份独立快照** `nowPos` 比对（不再自己比自己恒 0） | 已修 | — |

---

## 5. 逐条四态表 · 前端/API（20 条）

| ID | 报告位置 | 修复落点（代码事实） | 四态 | 备注 / 残余 |
|---|---|---|---|---|
| **WEB-01** | `EventsPanel.vue:85`、`TeamPanel.vue:73`、`IdentityPanel.vue:388/392/393`、`StockPanel.vue:36`、`main.ts:1-10` | ① `world.ts` 补**一整套行级 normalize**（`normalizeTeamRow`/`normalizeTeamMemberRow`/`normalizeStockItemRow`/`normalizeStockContainerRow`/`normalizeReservationRow`/`normalizeLedgerRow`/`normalizeGlobalEventRow`/`normalizeEventKindStat`/`normalizeVisitGrantRow`/`normalizeKnownPeerRow`/`normalizeAllowedPeerRow`/`normalizeIdentityBindingRow`/`normalizeIdentityPersonRow`/`normalizeIdentityRecoveryRow`/`normalizePendingCodeRow`/`normalizeThisBotPerson` 等，`:162-376`）+ `normRows` 批量入口（`:419` 等）；② 模板一律 `?? []`（`TeamPanel:71/74`、`IdentityPanel:404/408/409`、`StockPanel` 走 normalize 后的 `item`）；③ **错误边界双层**：`main.ts:31-37` `app.config.errorHandler` + 新增 `components/ErrorBoundary.vue`（`onErrorCaptured`）并包在 `App.vue:101` 的 `<RouterView>` 外 | 已修 | 这是本轮改动量最大的一条（`world.ts` +378），机制上覆盖了"任一行脏数据白屏" |
| **WEB-02** | `agents.ts:451-461`；`SetupView.vue:44-47` | `agents.ts:506` 判锁 → **`:519` 置锁** → `:525` `await` → `:536-543` `finally` 按结果释放（成功保留 3s 按钮锁、失败/离线**立即释放**）；`:554-574` `retryAgentAction` 同口径 | 已修 | **历史回归项，已真落地**（见 §6 前身核对 §4.2）。`SetupView.vue` 侧同步调整 |
| **WEB-03** | `agents.ts:636,654,396-398,84-87` | `agents.ts:97-100` 内部 `_lastError/_lastErrorAt` + **只读 getter**；`:105-113` `setError`/`clearError` 是**唯一**写入口（`readonly` 让直写在 TS 层就编不过）；`:450` 用 `lastErrorAt` 判 15s 过期；`:768` 等调用点已改 `setError` | 已修 | 约定用类型系统保证，比"注释约定"强 |
| **WEB-04** | `agents.ts:639-658,74` | `agents.ts:738` `terrainSeq`；`:772` `const seq = ++terrainSeq`；`:774-793` 超时置 `settled=true`（迟到回执 `if (settled) return`）；`:796-802` 写缓存前比对 `seq !== terrainSeq`、`:803` 再比 `currentAgent`；`:741` `invalidateTerrainCache()` 递增 `terrainSeq` 让在途回执作废，并在 `disconnect`/`destroy-agent` 调用（`:534`/`:569`） | 已修 | 三重裁决（settled / seq / owner）都比报告要求更严 |
| **WEB-05** | `board.ts:69-85,132-135` | `board.ts:82` `boardSeq`；`:91-94` **500ms 尾随防抖** `scheduleRefresh`；`:110/114` 旧回执丢弃；`:100` 忙时 `dirtyWhileLoading=true`、`:119` 结束补一次 | 已修 | — |
| **WEB-06** | `config.ts:141-153`；`SettingsView.vue:202-204` | 文件是 `web/src/stores/config.ts`：`:145-177` `assertConfigResponse`（四组配置 + `meta` 子字段全部补成安全形状）、`:179` `assertSaveResponse`、`:190-216` `async function call<T>(path, guard, init?)` 且 `:216` `return guard(data)`（**不再 `data as T`**）；视图侧 `meta` 提 `computed` | 已修 | — |
| **WEB-07** | `world.ts:331`；`EventsPanel.vue:84,88`；`world.ts:465` | `world.ts:652-660` `MAX_EVENTS_VIEW = 1000` + `slice(rows.length - MAX)`；`:575` 记录"视图已裁剪"供界面说明；`:253-255` `payloadText` 在 merge 时**预算**（模板不再双算）；新增 `components/world/EventTime.vue`（时间列独立订阅） | 已修 | — |
| **WEB-08**（+PERF-06） | `TerrainCanvas.vue:269-280,352-353,79-90,55-59` | `:459` `document.addEventListener('visibilitychange', onVisibility)`（**补上缺失的注册**）、`:479` `removeEventListener` 成对；`onVisibility` 定义在 `:372`；改为 `render-loop.ts` 按需渲染 + `:481-484` 卸载时作废分帧 | 已修 | **历史回归项，已真落地**（`grep -rn visibilitychange web/src` 得 459/479 正好一对） |
| **WEB-09** | `terrain.ts:100,116,130-134,143-145` | `terrain.ts:120-137` 复用同一 `Uint8Array`（不再多分配）、`:138-150` bbox 缺失改**一次 for 求 min/max**（不用 `Math.min(...arr)`）、`:168` `multi` 改数值 Set（`(x|0)*1000003 + (z|0)`） | 已修 | — |
| **WEB-10** | `QuickCommands.vue:32,38,17,22-25` | `QuickCommands.vue:20-23` 白名单转义 + `^[A-Za-z0-9_]{1,16}$`；`:41-45` `playerValid` 与提示；`:48-79` **唯一** `buildCommand(cmd, args)`（命令名正则 + 参数类型白名单：数字直写、字符串去引号/反斜杠后加引号）；`:95+` 快捷指令改 `{cmd, args}` 结构 | 已修 | — |
| **WEB-11** | `agents.ts:328,302-313`；`ChatStream.vue:126-128` | `agents.ts:360` **`connect` 时 `store.chatGap = false`**（`:355-359` 注释说明"只在 disconnect 置 true、从不复位"的旧缺陷）；`:380` 仍在断开时置 true | 已修 | — |
| **WEB-12** | `agents.ts:311`；对照 `:155-169` | `agents.ts:178/225` `void request<{ok?, code?, retryAfterMs?}>('listen-to-agents')`（走 ack 层，限流信息可见）；`subscribe()` + `armSubscribeWatch()` 抽成同一入口 | 已修 | — |
| **WEB-13** | `world.ts:393,395-404` | `world.ts:728` `SECRET_KEY_RE = /(token\|secret\|passwd\|password\|hash\|sha256\|pubkey\|publickey\|privatekey\|private\|signature\|sig\|cookie\|api[_-]?key\|credential)/i` —— **无 `$` 锚**（包含即脱敏）；`:730-739` `redactPayload` 递归 | 已修 | 比"白名单投影"更保守（宁可多藏） |
| **WEB-14** | `VaultView.vue:68-72`；`vault.ts:213` | `VaultView.vue:70-78` 文案与判据改"字节"；`vault.ts:135-137` `new TextEncoder().encode(value).length`（无 TextEncoder 时回退码元数并注明"偏小"） | 已修 | — |
| **WEB-15** | `vault.ts:104,170-179` | `vault.ts:109-116` `if (!Array.isArray(v)) return []` + 逐行 `typeof r.name === 'string'`/`hint` 兜底（`normalizeItem`） | 已修 | — |
| **WEB-16** | `SettingsView.vue:216`、`StockPanel.vue:117/189/220`、`FederationPanel.vue:160`、`TeamPanel.vue:105` | 四处模板的可见星号已改 `<strong>`/`<b>`；**反证**：对这四个文件做"排除注释行"的 `**` 扫描，仅 `SettingsView.vue:78/81/162`（JS 注释）命中，**模板内 0 命中** | 已修 | — |
| **WEB-17** | `StatusCard.vue:46/56/61/78`、`InventoryGrid.vue:56`、`TerrainView.vue:14` | `StatusCard.vue:20` 统一从已归一的 `g` 取值、模板 `:46` `{{ g?.biome \|\| '未知群系' }}`、`:56` `fmt(g?.health)`（`g` = `computed(() => s.value?.gameplay)`），不再 `s?.gameplay.health` 二层裸取 | 已修 | — |
| **WEB-18** | `diag.ts:175,227`；`DebugView.vue:35-43,94` | `diag.ts:226/246` 成功分支清 `diag.lastError`；`:10-23` `eventDetail` **落库时预计算**（`detail` 字段）；`DebugView.vue:57-63` `copy()` 包 try/catch 并把结果说给用户（无剪贴板/被拒/空内容三类文案） | 已修 | — |
| **WEB-19** | `App.vue:81-85`；`SettingsView.vue:610-626`；`InventoryGrid.vue:47-52` | `App.vue:88/91` 横幅 `role="alert" aria-live="assertive"` + 关闭按钮 `aria-label`；`SettingsView.vue:684-686` `role="dialog" aria-modal="true" aria-labelledby`、`:206` 打开即聚焦"取消"、`:217` Esc 关闭、`:229-231` 焦点陷阱与归还；`InventoryGrid.vue:48` 装备槽 `role="img"` + `aria-label` | 已修 | — |
| **WEB-20** | `diag.ts:190`；`TerrainCanvas.vue:79,90` | `diag.ts:205` `if (import.meta.env.DEV)` 门（生产不直出 warn）；`TerrainCanvas.vue:99-124` 模块级 `const CAPACITY = new WeakMap<THREE.InstancedMesh, number>()`，**不再 `(x as any)._cap = …`** | 已修 | — |

---

## 6. 逐条四态表 · 运维/部署（19 条：OPS-01~17、19、20）

> 说明：compose 相关内容（OPS-01/02/03/04/20）除读文件外，另用 **WSL docker 实际解析**过（§1.2）；`OPS-18` 在报告 §1.3 已剔除，不在此表。

| ID | 报告位置 | 修复落点（代码事实） | 四态 | 备注 / 残余 |
|---|---|---|---|---|
| **OPS-01** | `compose-smoke.ps1:96`；`compose.yml:32,34` | 新增 `mindcraft/docker-compose.smoke.yml`（只覆盖 `/app/world`、`/app/bots` 两个 target，源为 `./tmp/smoke-<id>/{world,bots}`）；`compose-smoke.ps1` 新增 `Get-ComposeArgs`，**8 个** compose 调用点（config / config --format json / up / restart / logs×3 / down）全部强制 `-f docker-compose.yml -f docker-compose.smoke.yml`；三道 **fail-closed** 门禁全在 `up` 之前（覆盖文件缺失或含生产挂载 ⇒ exit 1；插值失败 ⇒ SKIP exit 2 并点名缺哪个变量；解析后的挂载表必须两个 target 各恰好 1 条、`type=bind`、源在 `tmp/smoke-<id>/` 下、不得是 `server/world`/`mindcraft/bots`）；副本目录 `up` 前创建、`finally` 无条件删且删前校验路径 | 已修 | **实测反证**：base+smoke `config` 得到 `tmp/smoke-abc12345/{world,bots}`，生产路径命中 **0**。真跑烟测被禁令挡住（未跑），属"运行期证据缺口" |
| **OPS-02** | `docker-compose.yml:49` | `image: ghcr.io/viaversion/viaproxy@sha256:d13530d27b1556fcbef4085fc90fb3295a32afa2a19251804982a084c4b30c87`（**digest 钉死**，注释记 amd64/arm64 manifest digest）；台账说明该 ghcr 仓库**没有 2.x tag**（`tags/list` 只有 `latest`/`main`），故审计建议的"钉 2.2.x"不可执行，改钉 digest 是唯一可复现写法 | 已修 | 与报告"钉到具体 tag 或 `@sha256:<digest>`"完全一致 |
| **OPS-03** | `docker-compose.yml:48-59` | 实测 `config` 输出：`user: 1000:1000`、`read_only: true`、`tmpfs`（`/tmp`，注释 `mode=1777,size=64m`）、`cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`、`mem_limit: "805306368"`（768m）、`cpus: 1`、`HOME=/app/run` + `JAVA_TOOL_OPTIONS -XX:MaxRAMPercentage=70` | 已修 | 逐项复现报告的"加 user / read_only + 可写卷 / cap_drop / no-new-privileges / mem_limit / cpus / restart" |
| **OPS-04** | `docker-compose.yml:1-59`；`Dockerfile:120-121` | 两个服务都加 `restart: unless-stopped` + `logging: {driver: json-file, options: {max-size: 10m, max-file: "3"}}`（`config` 输出 :18-19、:48、:88-89、:100 可见）；注释写明"磁盘涨满会连带打挂备份/SQLite/存档写入" | 已修 | — |
| **OPS-05** | `lib/backup_config.ps1:76-80`；`backup-world.ps1:1077` | 选**方案 A**：`lib/backup_config.ps1:82-93` `keep=0` 判**非法**（warning 明确"0 不代表不保留，想只留最新 1 份请写 keep=1"）、合法区间 `1-365`；参数侧 `backup-world.ps1:111` `[ValidateRange(1,365)][int]$Keep = 7` | 已修 | 现行 `config/backup.json:10 keep: 7` ⇒ 零影响；台账把"为何选 A（B 方案 fail-open 风险不对称）"写清了 |
| **OPS-06** | `backup-world.ps1:1082-1085` | `:1251-1280` 去掉 `SilentlyContinue`：逐条 `Remove-Item -ErrorAction Stop` + try/catch + **`Test-Path` 回读**（"没报错但目录还在"也算失败）+ `$pruneFailed++` ⇒ 记 ERROR 到 `backup-auto.log` 并**退出码非 0**；`:709-745` 新增**两级空间预检**（上一份体积 ×1.5 软 / 源字节 ×50% 硬 + `Get-FreeSpaceBytes` 唯一实现） | 已修 | — |
| **OPS-07** | `harden:24,25,158-165,162,270` | `:28-34` 回滚改**真实可逆两步**（`/inheritance:e` **然后** `/remove:g` 四主体）+ 说明"只做第一步反而更宽"；`:262-285` 实现 `-Rollback`（逐项复验"继承已恢复且显式 ACE 已消失"）；`:102-121` 体检新增"目标 DACL 与父目录完全一致 ⇒ 很可能声明了但从未 -Apply"；`:635-645` `start-panel` 每次重建 token 后**立即收紧 DACL**（`:635-638` icacls `/inheritance:r` + `/grant:r` 三主体） | 已修 | 报告的两半（回滚可逆 + token 时点快照）都做了 |
| **OPS-08**（并入去重组 C） | `start-panel.ps1:320-328` | `:344-390` 非 0 退出码**分类处理**：`0` ⇒ OK；`3/4/5/1/default` 各自红字 + 专属修法（含"`server\plugins` 可写=投 jar 即代码执行"）；`| Out-Null` 已去掉（原文会显示）；`-AllowUnprotectedAcl` 为对称放行（打印红字风险声明）；`-DryRun` 也按门禁结论 `exit 1` | 并入 SEC-03（已修） | — |
| **OPS-09** | `harden:245-266` | `:370-400` 判据从"内容"改"**权限**"：`Test-FileReadWrite` 只开**读/写句柄**（0 字节文件读回 `$null` 合法），`UnauthorizedAccessException`/`SecurityException` 才算失败，`SharingViolation` 只提示不判失败；不再 `ReadAllBytes` | 已修 | 直接消除了"误报 exit 5 驱动危险回滚" |
| **OPS-10** | `install-backup-task.ps1:59-81` | `:57-137` 重写：**主判据=日志增长**（只认本次启动之后的行，`:79` 记 `$prevRunTime` 基线、`:100-101` `LastRunTime > prevRunTime` 判"是否本次"）、`LastTaskResult` 降为**附注**（`:115/134/137` 只进 detail）、三类结论分开（`:119` 超时无新增="可能没被真正启动"、`:134` "跑了但日志有 ERROR"、按配置跳过不算失败） | 已修 | — |
| **OPS-11** | `provision.ps1:415,428,438,432-436` | `:409-443` 落点改 **`server\.provision-staging.jar`**（同卷、`.jar` 结尾命中 `.gitignore`）→ **复验 sha256**（`:439` 不符即抛"拒绝落盘"）→ `Move-Item -Force`（**同卷原子 rename**）；本地拷贝与下载两条路都改 | 已修 | — |
| **OPS-12** | `release.ps1:672-678,769,679-682` | `:705-729` **token 改走 `-e MINDSERVER_TOKEN=<48 hex>`（完全不落盘）**；`--env-file` 只留 `MIND_SERVER_HOST`/`SETTINGS_JSON`（无凭据）；`:222-230` 落盘 env-file 立刻 `icacls /inheritance:r /grant:r <me>:F` 收紧到当前账户；`:206-215` 启动时清 **>1h** 的 `t10-env-*.env`/`t10-body-*.html` 残留 | 已修 | 报告说"更彻底是 token 走 `-e`"，实为**主要修法**，已选更彻底的那支 |
| **OPS-13** | `compose-smoke.ps1:403,632` | `:473-483` 板计数助手改 `node --input-type=module -e <src>`（**不落盘**，与 `Dockerfile:109` 同款）；`:662-668` 启动时清理旧版遗留 `%TEMP%\mc-board-count-*.mjs`；`:946` 明确不再需要删临时文件；并加了"源码无双引号/纯 ASCII"的启动期自检（PS 5.1 原生参数被引号切段的真坑） | 已修 | — |
| **OPS-14** | `restore-drill.ps1:251,767-769` | `:105` `$script:expectedAssertions = 15`；`:245-265` verdict = **"0 失败 且 断言条数 = 期望"**；`:261-263` report.json 增 `expected`/`actual`/`assertionsMatched`；`:285-287` md 与控制台写"期望/实际 N 条 + 条数不符就是 FAIL 的原因"；`:787-790` **退出码由 `$rep.verdict` 单一决定** | 已修 | — |
| **OPS-15** | `install-backup-task.ps1:142` | `:201-209` `$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name`，打印 `principal UserId：…（来源：WindowsIdentity::GetCurrent().Name）`，并用于 `New-ScheduledTaskPrincipal`；`:229/232` 失败分支回显 UserId | 已修 | — |
| **OPS-16** | `compat-lock.mjs:416` | `compat-lock.mjs:416-428` 写 `${LOCK_PATH}.tmp` → `fs.renameSync`（同目录原子）；失败时清 tmp + `fail()` 并指出"已保留原有 lock，未产生半截文件" | 已修 | — |
| **OPS-17** | `lib/backup_config.ps1:117-123,128-138` | `:148-163` 追加前若 `>1MB` ⇒ 轮转成 `backup-auto.log.1`（只留 1 份），单文件封顶约 1MB | 已修 | — |
| **OPS-19** | `stop-panel.ps1:6,20,50,44,139,54` | `:11` `$ErrorActionPreference = 'Stop'`；`:18-25` `Wait-EnterIfInteractive`（**三条判据**：`-DryRun` 不问 / `stdin` 被重定向不问 / 非交互会话不问）是**唯一** `Read-Host` 出口（`:25`）；`:39/44/63/70/93/173` 全部改走它，`:63` 保留"非 DryRun 才问" | 已修 | **历史回归项，已真落地**（`:139` 的原裸调用等价位置见 `:70`）。见 §6-R7 的**范围外**观察 |
| **OPS-20** | `docker-compose.yml:28-34`；`Dockerfile:117-118` | 新增/改写 `scripts/docker-preflight.ps1:64-143`：对 4 个 rw bind mount **真建/写 1 字节/删**探测文件（失败 ⇒ 退出码 1 + `chown -R 1000:1000` 与 `user:` 两条修法 + 劝阻 777）；`:94-137` 在 **PowerShell Core + Linux** 上比对目录属主 uid 与容器 uid **1000**；compose 侧 `:28-34` 注释讲清 uid 1000 写宿主 bind mount 的 Linux 坑与两条修法 | 已修 | 运行时"容器内 uid 1000 到底能不能写"**未实测**（需 Linux 宿主或 Docker Desktop 真跑），脚本已如实标注这一局限（`:74-76`、`:142-143`） |

---

## 7. 四条历史回归项 · 专门复核（报告的 §6.3）

| 回归项 | 报告要求的反证 | 本轮实测 | 结论 |
|---|---|---|---|
| **WEB-08 / PERF-06** | `grep -c "addEventListener('visibilitychange'" web/src` ≥ 1 | `grep -rn visibilitychange web/src/` ⇒ 只有 `TerrainCanvas.vue:459`（add）与 `:479`（remove），**成对**；`onVisibility` 定义在 `:372`；另有 `render-loop.ts` 按需渲染 + `:466/:480` 相机 `change` 成对 | **真落地** |
| **WEB-02** | 锁必须**在 await 之前** | `agents.ts:506`（判）→ **`:519`（置位）** → `:525`（await）；`:536-543` `finally`：成功保留 3s、失败**立即**删 | **真落地** |
| **SEC-03** | `config` 是否真进 **Apply 范围或门禁** | 双保险都成立：① `harden:64-75` `config\*.json/.yml/.yaml` 在 `$fileTargets`，`:220-227` 通配展开后由 `-Apply` 真写（`Set-Acl`/`icacls`）；② `start-panel:344-390` 体检升级为**门禁 `exit 1`**（含 `-DryRun` 也 exit 1），并有"目标 DACL 与父目录完全一致 ⇒ 从未 Apply"的专门判定。**注意**：机器上"当前 ACL 是否已收口"要等运维跑一次 `-Apply`（本轮禁令未跑），但"会不会再被静默放过"这一根因已关闭 | **真落地**（代码侧）；机器状态待 Apply |
| **OPS-19** | `Read-Host` 是否都加了守卫 | `stop-panel.ps1` 中 `Read-Host` **只出现 1 次**（`:25`，在 `Wait-EnterIfInteractive` 内），6 个调用点全部改走该函数；EAP 改 `'Stop'` | **真落地**（范围内）；`start-panel.ps1`/`deny-rcon-25575-in.ps1` 另有裸 `Read-Host`，见 §6-R7 |

---

## 8. 我审出的新增风险 / 回归观察

> 判据：报告第 2 点要求"空值守卫是否改语义、捕获是否吞成静默、加锁是否死锁、超时清理是否误杀、缓存是否脏读"。逐条对照后，**没有发现需要回滚的**，以下 9 条按严重度排列，均可由后续小改消化。

| # | 级别 | 条目 | 现象与影响 | 建议 |
|---|---|---|---|---|
| **R1** | 低 | CORE-07 幂等闩的**置位时机** | `agent.js:1577` `_taskEndApplied = true` 在 `history.add/save`（`:1578-1579`）与 `applyTaskEnd`（`:1584`）**之前**。若 `history.add/save` 抛错，异常冒到心跳的 catch（进程不死），但闩已被消耗 ⇒ 该任务的 `applyTaskEnd`（含 killAll/收场观测）**永远不会执行**，任务"判死了但没收场" | 把置位挪到 `applyTaskEnd` 之后，或用 `try/finally` 区分"副作用已落地"（与 SEC-07 的"只缓存副作用已落地"同一口径） |
| **R2** | 中低 | CORE-08 内部回合被**静默跳过** | `agent.js:843-847` 内部回合撞忙 ⇒ `return false`（只 warn）。死亡提示、初始化提示、会话超时催 prompt 都可能丢掉一拍。报告允许"最小做法只对内部回合加闸"，但"丢弃"与"排队"的取舍会让"她死了没反应"多一种解释 | 至少把"死亡提示"这一类改成排队（`opts.internal + opts.mustDeliver`），或丢弃时把消息塞回待处理队列 |
| **R3** | 低 | CORE-08 串行链的**重入死锁**面 | `handleMessage` 现在把所有回合串到 `_turnChain`。若将来某条**回合内部**又 `await this.handleMessage(...)`，会同链自等 ⇒ 死锁。当前已核：`conversation.js` 的 4 处、`agent.js:732/1335`、`modes.js:588` 都是**不 await**（`_safeTurn`/`guardTurn`/裸调用），`agent.js:642` 的 await 发生在初始化阶段（不在回合内）⇒ **当前无死锁** | 加一条注释/断言："回合内禁止 await handleMessage"，或改成可重入计数 |
| **R4** | 低 | PERF-15 指纹跳过的**可观测量** | 内容不变就不推（10s 心跳兜底）。若将来有 UI 依赖 `sampledAt` 显示"数据年龄"，会 10s 才跳一次。当前前端用本地 `clock` 算年龄（PERF-12 的共享时钟）⇒ 不受影响 | 保持现状；新增依赖 `sampledAt` 的字段时优先用本地时钟推算 |
| **R5** | 低 | PERF-08 合并窗口的**丢记忆面** | 500ms 窗口内被 SIGKILL/断电 ⇒ 最多丢 500ms 的记忆写入（`cleanKill` 走 `flushMemoryNow()` 同步写，正常退出不丢） | 保持；若要更严可把窗口降到 200ms 或对"最后一条玩家消息"立即 flush |
| **R6** | 低 | SEC-04 的 **CLI 语义变更** | `-ExcludeSecrets:$false` 现在直接 `exit 1`。已反证仓内**无调用方**（定时任务走 `-FromConfig`，`release.ps1`/`install-backup-task.ps1` 都不传），但仓外若有自定义脚本沿用过这个写法会突然失败 | 若担心兼容，可在错误文案里给出"把 `-ExcludeSecrets:$false` 改成 `-IncludeSecrets`"的一行迁移命令（当前文案已说明改用 `-IncludeSecrets`，够用） |
| **R7** | 中低 | **OPS-19 范围外**：`start-panel.ps1` 仍 `$ErrorActionPreference='Continue'` + 裸 `Read-Host` | `start-panel.ps1:31` 仍是 `'Continue'`，且 `:538/549/556/590/659/678` 共 6 处裸 `Read-Host '按回车…'`。在计划任务/CI/`stdin` 重定向下仍可能**永久阻塞**（这正是 OPS-19 抱怨的症状）。报告只点名 `stop-panel.ps1`，故不算本项未修 | 下一轮把 `Wait-EnterIfInteractive` 抽到 `scripts/lib/`，`start-panel.ps1` 也接上（EAP 改 Stop 要逐点加 `-ErrorAction SilentlyContinue`，改动面较大，建议单独排期） |
| **R8** | 低 | CORE-02 的**第 8 处**裸 async 调用 | `modes.js:588` `agent.handleMessage(role, …)` 是裸调用（`modes.js` 本轮未改、不在报告 7 处清单）。现在有 `installAgentCrashGuards` 的进程网兜住（"进程不死"），但错误只进 `console.error`，**不会**像 `guardTurn` 那样带上下文标签 | 用 `agent.guardTurn('模式重提示回合', …)` 包一层即可（一行） |
| **R9** | 低 | CORE-11 的面板语义仍偏 | `present` 恒 `true`（`agent.task` 无条件创建）、无 `type`/`startedAt`。面板"任务指示"仍可能显示"有任务"而实际没接单 | 按报告原修法：`present: !!agent.task?.data`、补 `type: agent.task?.type ?? null`、`startedAt` |

### 8.1 缓存/锁/超时专项（报告的 5 类新问题逐项判定）

| 检查项 | 结论 |
|---|---|
| **空值守卫是否改变原语义** | `CORE-01` 的守卫只加"非空"前置，判据表达式一字未改（`:339` 与旧 `:257` 同构）；`CORE-17` 在"实体未就绪"时**只 warn 并 return**（不做半套记录）——比旧行为"抛错 + 半套记录"更严；`CORE-10` 路径改根不改变"文件不存在 ⇒ `memory_not_found`"的返回语义。**未发现语义漂移** |
| **捕获是否把错误吞成静默** | 逐点 catch 一律带标签 + 栈（`guardTurn`/`_safeTurn`/`endConversation`/`commandFailureLine`），`commands/index.js:575-577` 还把错误**压成一行回给模型**（不是只记日志）；`harden`/`backup` 的 catch 都会计数并影响退出码。**未发现新增静默吞错** |
| **加锁是否引入死锁** | `_turnChain`（CORE-08）与 `pending_creates`（CORE-03，同步段 add + finally delete）、`pendingActions`（WEB-02，try/finally）、`IDEMPOTENT_ACKS`（SEC-07，纯 Map 无锁）四条锁路径都无嵌套等待；CORE-08 的理论重入面见 R3，**当前调用图无自等** |
| **超时清理是否误杀** | CORE-16 在 `finally` 清兜底 timer（正常路径也清，不会早清——清理发生在 `Promise.race` 结束后）；PERF-05 的清理定时器 `unref` 且"bot 未就绪就跳过这一轮"（`:1331-1334`），不会误删刚开始的数据；SEC-07 的 TTL 只清**已过期回执**（5min），命中即回放故不会误判"没执行过" |
| **缓存是否引入脏读** | PERF-03 的列缓存 1.5s TTL + **写路径精确失效**（`invalidateColumnCache` 在 `:661/:1106/:1130/:1254/:1267`）；`pruneFails` 删后 `invalidateFailCache`；WEB-04 地形缓存有 `terrainSeq` + `owner` 双裁决；WEB-05 有 `boardSeq` + `dirtyWhileLoading`。**未发现"改了库里但缓存还说旧值"的路径** |

---

## 9. 未修 / 部分修清单

### 9.1 部分修（2 条）

| ID | 已做 | 未做（报告原文要求） | 为什么不判"未修" |
|---|---|---|---|
| **SEC-05** | 删掉"已轮换 48 位"的**假断言**（这是本条最危险的部分：注释谎报会让下一个人跳过复核）；`Get-RconPasswordAudit` 运行时读文件核对长度并在 `-Verify`/安装后打印 | 「`-Verify` 增加"口令长度 ≥48"第 5 项断言（`exit 5`）」；「真轮换口令」（运行期动作） | 根因（提示与事实不符 + 无法自证）已关闭，长度已变成**每次可复现的运行时事实**；未加 `exit 5` 有明确理由（退出码契约是四种结论，`start-panel` 门禁按它判），且 `<16` 才告警的口径确实挡住了"口令为空/过短"。属**有意的口径偏差**，记部分修以便下游知情 |
| **CORE-11** | `this.task_id = task_data?.task_id ?? null` 写进 `Task` 构造函数 ⇒ `resetHellsKitchenProgress()` 复活、prompter 能读到、面板 `name` 变真 | 「`present: !!agent.task?.data`」；「顺带给出 `type` 与 `startedAt`」 | 报告标题点名的根因（`task_id` 从未赋值）已修，但"任务指示恒 `present:true`"这个同条症状**没修**，面板语义仍偏 |

### 9.2 未修（0 条）

无。**没有任何一条**落回"未修"。

### 9.3 已修但留有明确残余（5 条，非缺陷）

| ID | 残余 | 是否报告允许 |
|---|---|---|
| PERF-01 | 仍以 base64 传输（1.33× + 整串拷贝）、仍跑主线程（已分片 `setImmediate` 让出） | 是（"改传 ArrayBuffer / 移出主线程"是并列加强项，会动面板契约） |
| PERF-11 | 未做"并行压缩 / `tar` / 分卷" | 是（报告用"或"并列，台账列为未做项） |
| CORE-02 | 第 8 处 `modes.js:588` 未改（靠进程网兜住） | 报告只列 7 处；第 8 处不在清单内 |
| SEC-01 | `server\plugins` 的 Deny 写/删是**显式开关**（`-DenyPluginsWrite`），默认关 | 是（报告"另加 Deny 作为纵深"未要求默认开；注释已解释默认开会把运营者自己挡在外面） |
| SEC-04 | 脱敏实现是"口令值抹空"而非字面 `<REDACTED>` | 是（保密效果等价，恢复更友好） |

---

## 10. 「无证据断言」清单 · r12 更新版（2026-11-16 00:00）

> **口径**：本节的每一条都不是"修复不存在"，而是"结论需要真跑/真机/外部条件"。
> **r12（t23/t24）真跑了烟测与面板全链路之后，状态已变化**，故重排为四档：
> ✅ **已取得证据** ｜ 🟡 **有证据但限 Windows（不能外推）** ｜ ⬜ **仍无证据** ｜ ⚪ **不需要证据（已知边界）**
>
> 原 8 条（t13 时点）编号保留在"原编号"列，便于对照 `fix-verify.md` 历史版本。

| # | 断言 | r12 前 | **r12 后状态** | 现在的证据是什么 | 还差什么才算证明 |
|---|---|---|---|---|---|
| 1 | **OPS-01 烟测真的不碰生产存档** | 无证据 | ✅ **已取得证据** | t23 真跑（exit=0，8 阶段全 PASS），加**两条硬证据**：① `docker inspect .Mounts` 只有 5 条（`smoke-verifyme/{bots,world}` + settings.js + keys.json + profiles），**无任何生产路径**；② 容器内以 uid 1000 往 `/app/{bots,world}` 写 marker，宿主只在副本目录出现、生产目录 **marker 计数 0**。<br>**我另做的独立核对**：生产 `bots/_board/board.sqlite` 主文件 mtime 仍是 **2026-11-06 01:50**（内容未被写）；`server/world/level.dat` 的 22:55:54 与 t23 归因的"另一 agent 的真 MC 服务端 `All dimensions are saved`"一致 | 无（Windows 上已足够；Linux 宿主的行为差异见 #2） |
| 2 | **OPS-03/20 容器内 uid 1000 能否写宿主 bind mount** | 无证据 | 🟡 **有证据但限 Windows** | t23 实测：容器内 `uid=1000(node)`，写 `/app/{bots,world}` 成功（marker 落地）；viaproxy 侧 `User=1000:1000`、`ReadonlyRootfs=true`、`/app` 写入被 `Read-only file system` 拒绝、只有 `/app/run` 可写 | **本机是 Windows + Docker Desktop，bind mount 走 9p/virtiofs，属主被映射** ⇒ 成功**不能推出** Linux 原生可行。要证明须：原生 Linux 宿主上跑 `scripts/docker-preflight.ps1`（PowerShell Core）触发**属主 uid 比对**分支（脚本已有、Windows 不触发），或按审计修法先 `chown -R 1000:1000`。t23 文档 §3.2 已如实写这条边界 |
| 3 | **SEC-02 同网段真的连不上** | 无证据 | 🟡 **部分取得（只证明"绑了回环"）** | t24 真起面板时实测监听 **`TCP 127.0.0.1:8080 LISTENING`（非 0.0.0.0）** —— 这证明面板侧的绑定收敛真实生效；`server-net.mjs show` 也报 `server-ip=127.0.0.1` 目标=实际 | **"同网段另一台机器连不上 25565/25575"仍需第二台机器 + 主动探测**（报告 §5.1 明确未覆盖）。当前只能证明"服务只监听回环 = 从协议栈上不可从他机直达"，不能证明"没有旁路（如第三方转发/防火墙例外的反向放行）" |
| 4 | **PERF-01/02/03/04 的内存与耗时改善倍数** | 无证据 | 🟡 **部分取得（只有 plan3D 有真数字）** | r12/t25 实测 plan3D：病态图**基线 421ms（65821 节点）→ 默认预算 201ms（30720 节点，退化为可用部分路径）**；正常 60 格对角 729 节点不受影响；显式 `maxMs=400` ⇒ 401ms。这给了 **PERF-02/03 热路径阻塞**的一个真实量化点 | **PERF-01 的"全表装载 → SQL 分页"内存倍数**（+132MB → +31MB 是台账数字）**仍未独立复测**；需真机 `process.memoryUsage()` + `loopLagStats().windowMaxMs` 基线。PERF-04 的"每步两次查询 → 一次"属结构性证据，未做耗时对比 |
| 5 | **OPS-04 日志轮转真的封顶** | 无证据 | ✅ **已取得证据** | t23 实写约 12MB 后真实切成三卷：`-json.log 3,412,845B` + `.1 10,000,194B` + `.2 10,000,042B`；运行态 `LogConfig = {"Type":"json-file","Config":{"max-file":"3","max-size":"10m"}}` | 无（10m 封顶与 3 卷均实证） |
| 6 | **OPS-10/12/14 计划任务冒烟 / 发布自检 / 恢复演练** | 无证据 | ⬜ **仍无证据**（但 OPS-10 的**冲突**已修并有自测） | r12/t22 修掉了 OPS-10 与日志轮转的交互（判据改 `Test-BackupLogAdvanced`），并有 4 场景 + 3 边界 + 5 模式自测；OPS-14 的 `expectedAssertions=15` 与 verdict 单一决定退出码仍是代码级证据 | **三条都属禁令脚本**（`install-backup-task.ps1` / `release.ps1` / `restore-drill.ps1` 本体），本 session 未跑。OPS-10 要真证明须在**真 Task Scheduler** 上跑一次冒烟（t22 用了 stub，不碰真实调度器） |
| 7 | **SEC-07 幂等跨进程重启** | 无证据 | ⚪ **不需要证据（已知边界）** | 设计上就是内存 `Map`（TTL 5min / 上限 1000），进程重启即清空 | 不是缺陷：跨重启的幂等需持久化存储，属**设计边界**，台账已声明。若要跨重启，须另立设计（另存 DB 表 + 清理策略） |
| 8 | **`-Apply` 后的实际 ACL 形态** | 无证据 | ⬜ **仍无证据（关键待用户执行）** | t24 真机验证了**门禁在未收口时 fail-closed**（`-DryRun` → EXIT=1，体检 exit 3 被翻译成红字修法 + 「拒绝启动」，`[0/4]~[4/4]` 零命中）与**逃生门显式才放行**（加 `-AllowUnprotectedAcl` → EXIT=0 且 DryRun 零副作用：8080 仍空、node PID 集合与基线逐字相同） | **完全没跑 `-Apply`**（禁令 + 需用户亲手）。所以"收口后 DACL 长什么样 / 应用是否仍可读写 / 门禁是否转 exit 0 放行 / 同机其他账户是否真读不到凭据"**四项全未知**。~~这正是 `fix-00-修复台账.md` §4.1 留给用户的那一步~~ → **★ r13：这一步现在完全可选**（`fix-00-修复台账.md` §4.1 已改为"可选加固"，§9.4/§9.5 写了代价与"什么时候才真该收口"）。"仍无证据"依然成立，但**它不再是待办事项** |

### 10.1 r12 新增的两条边界（不在原 8 条内）

| 断言 | 状态 | 说明 |
|---|---|---|
| **面板"被服务的产物 = 被校验的产物"** | ✅ **已取得证据（我独立复核）** | t24 的链：首页引用 `assets/index-BM0GJk5J.css` + `assets/index-Dmm8aOHf.js` → 与 `MANIFEST.entryAssets` **逐字一致**；**我另做**：① 17 个清单文件 sha256 与磁盘**逐个相符**（0 mismatch）；② 磁盘上该 CSS 恰好 **14558 B** = t24 报的 `200 size=14558`；③ `web_dist_manifest_unit --verify-only` **10/10 PASS**，其中"产物绑定的源码指纹与当前 `web/src` 一致"= `sha256:6e327cc4…`（47 输入）。⇒ **"200 状态码"本身什么都不能证明，但"引用名 ∈ 清单 + 全量哈希相符 + 源码指纹相符"这条链能证明** |
| **`modes.js`/`nav_core.js` 之外是否还有裸 async / 超时后仍发放锁** | ✅ 已取得证据 | R7 第 8 处已闭合（全仓 grep 反证，见 `fix-00-修复台账.md` §7.4）；`nav_lock_unit` 6/6（含 `B 等 331ms 后返回 null`），t29 探针 15/15、回归哨兵 2/2 —— 我本轮重跑全部通过 |

### 10.2 一句话总结（给用户）

**r12 之后，"能不能用"这类问题基本都有真证据了**（烟测隔离写入不落地、日志轮转、面板启动/停止全链路、产物链一致性、plan3D 有界性）。
**仍然只能靠你亲手做的是第 8 条（`-Apply` 收口 ACL）** —— **★ r13：这一条现在是可选的**，不跑照常启动（启动路径零门禁，见 `fix-00-修复台账.md` §9）；**只能换环境才能证明的是第 2 条（Linux 原生 uid）和第 3 条（同网段不可达）**；**属于禁令/已知边界的是第 6、7 条**。

---

## 11. 复核方法备注（供下一轮复用）

1. **优先看 diff，不看注释**：`mindcraft/` 是**嵌套 git 仓**（`mindcraft/.git` 独立），根仓 `git status` 看不到 `src/` 的改动 —— 第一轮若只看根仓会误判"运行时一行没改"。必须两仓分别 `git status`/`git diff`。
2. **"注释里写 ID"不等于"修了"**：本轮实现方大量使用 `★ R11 XXX-nn` 标记，正因如此**每条都要落到具体代码行**（例如 CORE-11 的标记很多，但 `present` 那半确实没改）。
3. **重点打"门禁永远绿"的两类**：PERF-05（单测绿但生产零调用）与 CORE-02（lint 绿但裸调用）—— 前者查**调用点**（`_startFailPruner` 在 `:386`），后者查**兜底是否真装上**（`agent.js:130-133` 模块求值期 + `_isAgentSubprocess()` 判据）。
4. **静态检查能抓的比想象多**：`node --check` 全过 + `eslint` 23 文件干净 + `vue-tsc` 干净 + PS Parser 29 个全过 + `docker compose config` 三套，基本排除了"语法级半成品"。
5. **测试是反证不是证明**：`unit_all 165/165`、`ops-regression 195/0` 说明"没打破既有契约"，**不**说明"新行为正确"——所以每条仍要读代码。

---

*本文件只读复核产出：未改动任何源码/配置/ACL，未运行任何写操作类脚本，未 `git commit`/`push`。所有命令与输出见 §1，逐条结论见 §2–§6，风险见 §8，边界见 §10。*

---

# 12. r12 复核（t27，2026-11-16 00:00–00:30）

> **范围**：复核 t23（真机验证：烟测隔离/容器 uid/日志轮转）、t24（面板门禁与启动全链路）、t25（plan3D 时间预算）、t26（重入断言 + 立即 flush）。
> **标准**：与 §11 同一套 —— 打开代码看，不信台账文字；"真跑"类证据另行审它**证明得够不够**。
> **约束**：只读源码（t23/t24 是别人跑的，我只审结果与代码），唯一写入是 `docs/`；未起容器/面板，未跑 `-Apply`/provision/release/backup/restore-drill，未 commit。

## 12.1 结论速览

| 单 | 结论 | 关键判定 |
|---|---|---|
| **t25** plan3D 时间预算 | **真落地** | 等价性（对 `git HEAD` 旧实现，`maxMs=Infinity`）**逐字节一致**；**预算用尽 vs 无路径真可区分**（`BUDGET` 带 `budget.kind` / `NO_PATH` 无该字段）；默认 200ms **不影响正常路径**（729 节点），只对病态图（421ms）生效 |
| **t26** R3 重入断言 | **真落地，且不打断生产** | ALS 包住整回合；**非严格模式只 `console.error` 不抛**；严格模式（`AGENT_STRICT_TURN=1` 或 `NODE_ENV=development`）才抛，而**生产路径没有任何地方设 `NODE_ENV`** |
| **t26** R5 玩家消息立即落盘 | **真落地，且未抹掉 PERF-08** | 判据 `isInternal !== true && fromOtherBot !== true` ⇒ **只对真玩家发言** `flushMemoryNow()`；内部提示/命令循环仍走 500ms 窗口 |
| **t23** 真机验证 | **证据充分（Windows 内）**，Linux 不能外推 | 两条硬证据（`docker inspect .Mounts` 无生产路径 + marker 写不到生产）**成立**；uid 结论**只限 Windows/9p**，t23 自己写明了这条边界 |
| **t24** 真机验证 | **证据链成立**（我独立复核了产物链） | "200 状态码"本身不证明任何事；但**引用名 ∈ 清单 + 17 文件哈希全对 + 源码指纹相符 + 14558B 对得上**这条链能证明"被服务的产物 = 被校验的产物" |

## 12.2 t25：plan3D 时间预算（逐条核）

| 检查项（任务点名） | 代码/实测 | 判定 |
|---|---|---|
| **预算用尽 vs 无路径可区分** | `path_3d.js:755` `code: budgetKind ? 'BUDGET' : 'NO_PATH'`、`:757` `...(budgetKind ? {budget: budgetInfo()} : {})`；探针 3 组断言分别验 `BUDGET(kind=time)` / `BUDGET(kind=nodes)` / `NO_PATH 且 !('budget' in r)` | ✅ 可区分（两种"失败"码不同 + 诊断字段有无），且 `budget.kind` 还能再分"时间/节点" |
| **等价性（未超预算时逐字节一致）** | 探针 `tmp/r12_plan_budget_probe.mjs:33` 用 **`git show HEAD:src/agent/library/path_3d.js`** 生成 OLD_P3（仅重写 import 路径），`:116-120` 对比 `path/nodes/cost/surfaces` 指纹。4 个用例全等：正常对角 729 节点、病态 65821 节点、`to=null`、`maxNodes=500` | ✅ 真双实现对比（不是"同一份代码关掉开关"）。`maxMs=Infinity` 时 `:371` `deadline !== Infinity &&` 整条短路 ⇒ 连 `Date.now()` 都不多调 |
| **默认值是否让既有长距离用例退化** | 正常 60 格对角：**729 节点、默认预算下 path/nodes/cost 与关预算相同**（远低于 200ms）；病态图：421ms → 201ms，返回**部分路径（`ok:true`，带 `budget`）**而非硬失败 | ✅ 正常路径无退化；病态场景**行为改变**（详见 §12.6 风险 R10） |
| 非法值不静默关预算 | `:187-189`：`Infinity`→Infinity；`Number.isFinite(x) && x>0`→floor；**其余（NaN/0/负数/undefined/null）→ 默认 200** | ✅ 与"误当 Infinity 就静默关预算"相反，有断言覆盖 |
| executor 侧折码 | `executor.js:1197-1212`：BUDGET **仍折成契约码 `NO_PATH`**（BUDGET 未注册进 `contract.CODES`，`fail()` 会抛），但 `data.budgetExhausted/planBudget/planCode` + message 三要素保留 | ✅ 折码是刻意取舍，可区分性靠 data + message 兜住 |
| 调用点是否都传 maxMs | src 共 3 处：`executor.js:1130/1174`（`maxMs: planMaxMs`）、`skills.js:5912`（t28 补）。`tools/bench_*/probe_*/test_*` 吃默认 | ✅ src 全覆盖；tools 已在 t25 台账列为"未覆盖" |

## 12.3 t26：R3 重入断言 + R5 立即 flush（逐条核）

| 检查项（任务点名） | 代码/实测 | 判定 |
|---|---|---|
| **非严格模式只记日志、不打断生产** | `agent.js:895-908`：命中 `turnStore?.inTurn === true && turnStore.agent === this` ⇒ `console.error(...)`；`if (STRICT_TURN) throw`，**否则不抛**继续走原有逻辑 | ✅ 生产默认（无 `AGENT_STRICT_TURN`、非 `NODE_ENV=development`）**只吵一句**，行为不变 |
| 严格模式触发条件是否安全 | `:100-107`：`AGENT_STRICT_TURN` ∈ {1,true,yes,on} → true；∈{0,false,no,off} → false；否则看 `NODE_ENV === 'development'`。**我 grep 全仓**：`NODE_ENV` **只出现在这三处判据自身**（`agent.js:96/106/904`），**Dockerfile / docker-compose / scripts 全都没有设它** | ✅ 生产不会被"意外开严格模式"打挂。（残留：开发者若手动 `NODE_ENV=development` 跑**真 bot**，嵌套会抛 —— 见 §12.6 R11） |
| ALS 是否真包住整回合（否则断言是死的） | `:958-967` `return await turnContext.run({inTurn:true, agent:this, source}, () => this._handleMessageTurn(...))`；`finally` 复位 `_inTurn`/`_turnBusy`（`:968-971`） | ✅ 包住整个回合含所有 await |
| 是否误报**正常并发** | 判据含 `turnStore.agent === this` ⇒ 跨 agent 调用放过；且 ALS 只在本回合的 async 链里可见 ⇒ 心跳/玩家聊天的并发调用 `getStore()` 为 `undefined`，不误报（探针 24/24 含"外部并发不误报"） | ✅ 这是选 ALS 而非计数器的直接收益 |
| **立即 flush 是否只作用于玩家消息** | `agent.js:1584-1587` `shouldFlushMemoryFor({isInternal, fromOtherBot})` = `isInternal !== true && fromOtherBot !== true`；接线 `:1086-1090`：玩家→`flushMemoryNow()`，其余→`saveMemoryQuietly()` | ✅ 只有真玩家发言破例；内部提示/别的 bot/命令循环仍走窗口 |
| 是否抹掉 PERF-08 收益 | 命令循环那处落盘与所有内部提示仍走 500ms 合并窗口（`:1088-1089`），只有受**人类打字速度**限制的玩家发言同步写 | ✅ 收益主体保留 |

> 措辞校正：t26 自述"新增**纯函数** `shouldFlushMemoryFor`"，实际是**类方法**（`agent.js:1584`，挂在 `Agent` 上）。语义与可断言性不受影响（用例可在实例/原型上断言），仅是台账措辞与代码形态不一致，记为 §12.6 R12。

## 12.4 t23：真机验证 —— 审"证明得够不够"

| t23 的证据 | 它真能证明什么 | 不能证明什么（我的判定） |
|---|---|---|
| `docker inspect .Mounts` 只有 5 条、无生产路径 | 运行态**容器根本挂不到** `server/world` 与 `mindcraft/bots`（配置层 + 运行态双层） | —（这条是**硬证据**，比 config 静态解析强） |
| 容器内 uid 1000 写 marker，宿主只在副本出现、生产计数 0 | 写入**真的落在副本**、**没落到生产** | —（这条同样硬） |
| 前后指纹：2036 文件、新增 0 删除 0；16 内容 + 8 mtime 变化逐文件归因 | 生产侧**没有增删文件**，且每处变化都能对到并发活动（另一 agent 的真 MC 服务端 22:49:59→22:55:54 `All dimensions are saved`；`backups/world-20261115-225555` 创建于 22:56；单元测试 fixture 23:37–23:38） | 归因是**取证式判断**，不是"实验室隔离"证明。我另做了更硬的一条：**生产 `bots/_board/board.sqlite` 主文件 mtime 仍是 2026-11-06 01:50**（内容没被写），只有 `-shm`(WAL 索引) 是 22:56 —— 那是**并发读者**（t24 真面板起的 bot）碰的，与烟测容器无关 ✓ |
| OPS-04 日志轮转：实写 ~12MB → 三卷 10,000,194B / 10,000,042B / 3,412,845B | 10m 封顶 + max-file 3 **真实生效** | —（✅ 已取得证据） |
| OPS-20 uid 写入成功 | **Windows/9p 下**容器 uid 1000 能写 bind mount | **不能推出 Linux 原生可行**（9p 映射属主，会掩盖真实 uid 语义）。t23 文档 §3.2 已写明这条边界并指向 preflight 的 Linux uid 比对分支 + `chown -R 1000:1000` —— 判定与任务一致：🟡 **限 Windows** |

**我额外发现的一处副作用（t23 没收尾的）**：`mindcraft/services/viaproxy/` 下出现了 **7 个未跟踪的 yml + `logs/` `jars/` `plugins/` `viabedrock/` `saves.json`**（时间戳 23:54–23:55）。原因：compose 把 `./services/viaproxy` bind 到 `/app/run`（`docker-compose.yml:145`），而 viaproxy 启动时会往 working dir 写默认配置。⇒ 这是 t23 跑 viaproxy 的**运行副产物，未清理**，会污染 `git status` 且可能被误提交（详见 §12.6 R13）。

## 12.5 t24：真机验证 —— 审"200 能不能证明产物是新构建"

**答案：单独的 200 什么都不能证明。** 但 t24 的链是完整的，且我**独立复核了每一环**：

| 环 | 内容 | 谁验的 | 结果 |
|---|---|---|---|
| ① 被服务的 HTML 引用**内容哈希名** | `assets/index-BM0GJk5J.css` + `assets/index-Dmm8aOHf.js` | t24；**我复核** `grep -oE 'assets/…' index.html` | ✅ 一致 |
| ② 这些名字 == 清单 `entryAssets` | `MANIFEST.entryAssets = ["assets/index-BM0GJk5J.css","assets/index-Dmm8aOHf.js"]` | **我复核** | ✅ 逐字相同 |
| ③ 清单 17 个文件的 sha256 与磁盘**逐个相符** | — | **我复核**（python 逐文件 hash） | ✅ 17/17，0 mismatch |
| ④ 清单绑定的**源码指纹** == 当前 `web/src` | `source.hash = sha256:6e327cc4…`（47 输入） | **我复核** `web_dist_manifest_unit --verify-only` | ✅ 10/10 PASS，含"产物绑定的源码指纹与当前 web/src 一致（防改了源码没重建）" |
| ⑤ 服务端返回的**字节数** == 磁盘该文件大小 | 200 `size=14558` | **我复核** `ls -la` | ✅ 磁盘 CSS 恰好 **14558 B** |
| ⑥ 构建时间 == 本次启动 | `generatedAt = 2026-11-15T14:49:46Z`（= 22:49:46 本地），文件 mtime 22:49 | **我复核** mtime | ✅ 一致 |

⇒ **结论：可以证明"被服务的产物 = 被校验的产物 = 当前源码的构建"**（前提是 ④ 的 VerifyOnly 通过，而它刚通过）。
另：t24 报的 **401（裸访问）/ 200（带 token）** 是 F-WEB-201「HTTP 层也要 token」的**设计行为**，不是故障——与 `auth_gate` 的既有契约一致。

## 12.6 本轮复核新审出的风险（5 条，均低/中低）

| # | 级别 | 条目 | 现象（看到什么就说明是它） | 建议 |
|---|---|---|---|---|
| **R10** | 中低 | **t25 把"病态图上的完整路径"换成了"部分路径"** | 长距离/极复杂地形下 bot **分段走**（多轮重规划），日志出现 `3D 规划失败（BUDGET…**预算用尽**…这**不代表没有路**）`；同场景改前是 421ms 一次算完 | 这是**有意的取舍**（把无界阻塞换成有界失败）。若现场觉得"分段"太频繁：调用方 `walkTo({planMaxMs: 600})` 放宽，或对已知远距离目标显式调大；不要改默认值 |
| **R11** | 低 | **`NODE_ENV=development` 会打开严格回合模式** | 开发者用 `NODE_ENV=development` 跑**真 bot** 时，一旦出现回合内嵌套 `handleMessage` 会**真抛**（生产默认不会） | 保持现状即可；若要绝对安全，可要求"严格模式仅在显式 `AGENT_STRICT_TURN=1` 时开"，或在 `main.js` 启动日志打印 `isStrictTurnMode()` |
| **R12** | 低 | 台账措辞：`shouldFlushMemoryFor` 是**类方法**不是"导出的纯函数" | 只有在别人按"import 一个纯函数"去找它时才会困惑 | 改台账措辞（不改代码） |
| **R13** | 低 | **t23 的 viaproxy 运行副产物未清理** | `git status` 里 `mindcraft/services/viaproxy/` 多出 7 个 `??` yml + `logs/ jars/ plugins/ viabedrock/ saves.json`（23:54–23:55） | 二选一：① 删掉这些运行产物（保留 `README.md`）；② 把 `services/viaproxy/{logs,jars,plugins,viabedrock,saves.json,*.yml}` 加进 `.gitignore`（**注意别把 README.md 和未来要提交的配置一起忽略**）。**不要**提交它们 |
| **R14** | 低 | `tools/path3d_tunnel_unit.mjs` 等单测**吃默认 200ms 预算** | 慢机器/CI 上若某用例逼近 200ms，会抛 BUDGET 变成"偶发红" | 现用例地图极小（7 格/1 格）实测 3/3 秒过，风险低；建议给单测显式传 `maxMs: Infinity`（保持"测算法"而非"测预算"） |

## 12.7 本轮重跑的全量证据（原样）

> 全部在**正确 CWD** 执行（`unit_all` 在 `mindcraft/`；`npm run typecheck` 在 `web/`）。

| # | 命令 | 原样结果 |
|---|---|---|
| 1 | `cd mindcraft && node tools/unit_all.mjs` | `165/165 个脚本通过，5 个跳过`（0 FAIL） |
| 2 | `node scripts/tests/ops-regression.mjs` | `ALL PASS: 195 passed, 0 failed` |
| 3 | `node scripts/tests/acl-regression.mjs` | `ALL PASS: 27 passed, 0 failed, 1 skipped` |
| 4 | `node scripts/tests/compat-lock-unit.mjs` | `PASS  11 项全部通过` |
| 5 | `node scripts/compose-gate.mjs` | `PASS  compose 可解析，每个 service 的 environment 至多一处…` |
| 6 | `cd web && npm run typecheck` | 无诊断输出（干净） |
| 7 | `cd mindcraft && node tools/web_dist_manifest_unit.mjs --verify-only` | `ALL PASS: 10 passed, 0 failed`（含源码指纹一致） |
| 8 | `cd mindcraft && node tools/test_codes.mjs` | `合计 6 PASS / 0 FAIL` |
| 9 | `cd mindcraft && node tools/nav_lock_unit.mjs` | `6/6 个用例通过` |
| 10 | `cd mindcraft && node tools/path3d_tunnel_unit.mjs` | `3/3 个用例通过` |
| 11 | 根 `tmp/r11_core01_conversation_unit.mjs` | `ALL PASS  pass=16 fail=0` |
| 12 | 根 `tmp/r11_core02_03_guards_unit.mjs` | `ALL PASS  pass=29 fail=0` |
| 13 | 根 `tmp/r11_core_rest_unit.mjs` | `ALL PASS  pass=62 fail=0` |
| 14 | 根 `tmp/r11_r1_taskend_unit.mjs` | `ALL PASS  pass=31 fail=0` |
| 15 | 根 `tmp/r11_r3_r5_unit.mjs` | `ALL PASS  pass=24 fail=0` |
| 16 | `mindcraft/tmp/r12_plan_budget_probe.mjs` | `22/22 个用例通过` |
| 17 | `mindcraft/tmp/r12_skills_preview_probe.mjs` | `8/8 个用例通过` |
| 18 | `mindcraft/tmp/t29_acquire_nav_bounded_wait_probe.mjs` | `15/15 个用例通过` |
| 19 | `mindcraft/tmp/t29_navlock_regression.mjs` | `2/2 个用例通过` |
| 20 | `mindcraft/tmp/core11_task_state_probe.mjs` | `16/16 个用例通过` |
| 21 | `mindcraft/tmp/control_rest_probe.mjs` | `34/34 个用例通过` |
| 22 | `cd mindcraft && node --check` 7 个 r12 改动文件 | 全部 `check=OK`（path_3d/executor/skills/nav_core/agent/history/test_codes） |
| 23 | `cd mindcraft && npx eslint` 同 7 文件 | 无输出，`eslint_rc=0` |
| 24 | 独立核对：17 个 web-dist 文件 sha256 vs MANIFEST | `files checked: 17 mismatch/missing: 0`；`index-BM0GJk5J.css disk-bytes=14558` |
| 25 | 独立核对：生产 `bots/_board/board.sqlite` mtime | 主文件 `2026-11-06 01:50`（未写）；`-shm` `22:56:07`（并发读者） |

## 12.8 本轮我做/没做什么（边界声明）

- **做了**：读代码（t25/t26 全部关键路径）、重跑全部套件与 8 个 r11/r12 探针、独立核对产物链（哈希/字节数/源码指纹）、独立核对生产 mtime、grep 反证 `NODE_ENV` 与 `handleMessage` 裸调。
- **没做**（属他人或禁令）：没起容器/面板（t23/t24 的活且必须由它们清场）、没跑 `-Apply`/provision/release/backup/restore-drill、没改任何源码、没 commit。
- **没验**：t23 的"逐文件归因"我只抽查了 world/level.dat 与 board.sqlite 两处（都吻合）；其余 22 处未逐条复核——它们的性质是取证归因，不是隔离证明。

---

# 13. r13 复核（t35，2026-11-16）—— 启动路径零门禁：文档收口 + 代码复核 + 全量证据

> **范围**：① 清理 `docs/` 里"必做 ACL / 不做就起不来"的旧指令；② 复核 t30 是否把 ACL 门禁**真**从启动路径清干净（不信台账，看代码 + grep + 真跑）；③ 重跑全量证据；④ 在 `fix-00-修复台账.md` 加 §9。
> **标准**：与 §11/§12 同一套 —— 打开代码看，不信台账文字；"真跑"类证据另行审它**证明得够不够**。
> **约束**：只读源码（`scripts/` 是 t30 的写域，我一行未动），**唯一写入是 `docs/` 下三个 md**；未跑 `-Apply`/provision/release/backup/restore-drill/compose-smoke，未起容器，未启停面板，未 commit。

## 13.1 结论速览

| # | 复核项 | 判定 |
|---|---|---|
| 1 | **文档旧指令清理** | **完成**。`fix-00` 顶部加 r13 横幅 + §0/§2.2/§3#2/#3/§4/§4.1/§4.2/§7.3/§8.0/§8.2/§8.4#1/#4 逐处更正或标注为历史 + 新增 §9；`fix-acl` 顶部横幅 + §0 表注 + §0「上线顺序」+ §7 第 1 条 + §8 复现命令；本文件顶部横幅 + §10 第 8 条 + §10.2。**详见 13.2** |
| 2 | **`start-panel.ps1` 零门禁** | **干净**。`param()` 只剩 `[switch]$DryRun`；`harden-credentials` / `AllowUnprotectedAcl` / `AllowUnprotectedRcon` / `StrictAcl` / `[门禁]` **各 0 命中**；RCON 段内 `exit 1` = **false**；ACL 相关代码只剩 token 的 `icacls`（`:590-591`） |
| 3 | **`provision.ps1` / `release.ps1`** | **无 ACL 门禁调用**。`provision`：`harden|acl` **0 命中**；`release`：无 `harden-credentials`，唯一 ACL 代码是 `Protect-TempFileAcl`（收它**自己**的临时 env 文件，OPS-12） |
| 4 | **测试契约是否"反向改写"而非删除** | **真反向**。三处都能看到"旧断言 → 新断言"的成对注释与更具体的判据（`:268-272`、`:781-806`、`:893-915`），且新增了**正向证据**断言（"继续到 `[0/4]`"）。**这是需求变更导致的契约变更**，不是有人把测试改坏 |
| 5 | **`-DryRun` 真跑** | **EXIT=0**，`[0/4]`→`[4/4]` +「[DRYRUN] 演练完成」；`门禁`/`拒绝启动`/`AllowUnprotected`/`StrictAcl` **各 0 命中**（13.5） |
| 6 | **全量证据** | **7 条全绿**（13.6）：`unit_all 165/165`、`ops-regression 194/0`、`acl-regression 31/0`、`compat-lock-unit 11/11`、`compose-gate PASS`、`vue-tsc` 干净、`test_codes 6/0` |
| 7 | **剩余引用** | **8 行 / 分 3 组，逐条判定见 13.4**。三组都在 `scripts/`（t30 写域，**我无写权**）：① `start-panel.ps1:68-69`（过时注释，不影响行为）；② `deny-rcon-25575-in.ps1:67/377/389`——其中 `:389` 是**打印给用户看的说明**「门禁会拒绝启动」，已不成立（**最该改的一条**）；③ `provision.ps1:607/608/705`（措辞，实质正确）。**无一处在启动路径造成阻断** |

**四态（本轮的复核对象是"文档 + 清理"这件事，不是 79 项）**：

| 四态 | 条数 | 说明 |
|---|---:|---|
| 已完成 | **6** | 13.1 的 1–6 全部落地并有证据 |
| 部分完成 | **1** | 第 7 项：残留 **3 组 / 8 行** `scripts/` 侧的过时措辞（**不影响行为**，但 `deny-rcon:389` 的提示会误导用户）—— **我无写权**，已在报告里点名 |
| 未完成 | **0** | — |
| 无法验证 | **0** | "交互式真等回车"等既有边界沿用 §12.8/t20 的声明，不是本轮新增 |

## 13.2 文档清理明细（逐处：读到什么 → 现在是什么）

**`docs/audit-r11/fix-00-修复台账.md`**

| 位置 | 原文（错） | 现在 |
|---|---|---|
| 顶部（§0 之前） | 无 | **新增 r13 横幅**：一张"你可能读到 → 现在的事实"对照表（必做 ACL / 门禁 exit 1 / 逃生门参数 / provision-release 的 ACL 步骤…共 7 行）+ 指向 §9 与 §13 |
| §0「还剩什么」第 ③ 条 | 「**6 类必须由用户亲手执行**（ACL `-Apply`…）」 | 改为「6 类**要在你自己机器上做的动作**」，并加 r13 更正：**ACL 与口令两项都可选**，其余是"改了对应配置/源码才需要" |
| §1.1 SEC-03 行（改动位置列） | 「`start-panel.ps1:344-390`（体检升级为 `exit 1` 门禁 + `-AllowUnprotectedAcl`…）」 | 追加「**★ r12/r13：这一段门禁已整段删除**；`harden` 侧改动保留，`start-panel` 侧已无 ACL 代码」 |
| §2.2①「为什么没修」（SEC-05 `exit 5`） | 「`start-panel.ps1` 的门禁按这四态分类打印修法」 | 注明该门禁已删除，但**脚本自身的退出码契约未变、理由照旧成立** |
| §3 回归风险 #2 | 「正路是 `-Apply` 后的正常状态」 | 改为「**r13：只有你自己跑过 `-Apply` 才会遇到本行**；不跑就不会有」 |
| §3 回归风险 #3 | 「SEC-03 门禁 `exit 1` …面板**可能直接被挡在启动外**（这是设计目标）」+「跑一次 `-Apply` 再启动；排障可临时 `-AllowUnprotectedAcl`」 | **整行标为作废**（删除线）+ 换成 r13 实证：「同一台机器（50 条过宽 ACE + plugins 可写）`-DryRun` 仍 **exit 0** 跑完 `[0/4]`→`[4/4]`」+「无需处置；`-AllowUnprotectedAcl` 参数已删除」 |
| §4 标题 | 「**必须**由用户亲手做的事」 | 「**需要你在自己机器上做的动作**」+ 前置说明加 r13 口径：**本节没有任何一项是启动前必须做的** |
| §4.1 标题 | 「收紧 ACL —— **必做**，且要跑两次（先看后改）」 | 「**可选加固（不跑不影响使用）**」+ 顶部引用块写明"原来是必做""先读代价再决定" |
| §4.1 命令注释 ③ | 「应 exit 0；**这就是面板启动时那道门禁的同一判据**」 | 「这是只读体检自己的判据，**与面板启动无关**（面板不跑它）」 |
| §4.1 正文 | 只有"前置/可选/-DenyPluginsWrite/回滚" | **新增"代价（读清楚再决定，四条）"**：① 会收掉未登记 SID（`S-1-4-…`、数字权限 ACE），建议在**非沙箱的交互式会话**执行并前后对比；② 只收紧本仓库属**局部修补**（`E:\` 继承仍在）；③ 可能影响其它工具账户；④ 不是"一次就永久"（OPS-07）。另加 `-Scope plugins` 两行 |
| §4.2 标题/正文 | 「轮换 RCON 口令 —— 建议做，非阻断」 | 「—— **可选，建议但非必须**」+ 新增引用块：不轮换也能用；当前 `server-ip=127.0.0.1` ⇒ **局域网本来就爆破不到**；它是"万一有人把 bind 改回 `all`"的纵深 |
| §7.3「门禁未被削弱」行 | 「ACL 门禁与 RCON 门禁代码未动」 | 标注「**t20 时点**」+「★ r12/r13 后这两道门禁**都已被删除/降级**，本条只作当时记录，不是现状」 |
| §8.0 表格「你还需要亲手做的事」 | 「**仍是 6 类，其中只有 1 类是"必须"**（`-Apply`）」 | 「**仍是 6 类，但没有一类是"必须"**（r13：ACL 也降为可选）」 |
| §8.2 表「ACL 门禁 fail-closed」行 | 描述 EXIT=1 / 拒绝启动 / `-AllowUnprotectedAcl` 放行 | 整行标为「**r13：该门禁已删除，本行只作历史**」+ 补「同一机器条件不变，现在 `-DryRun` **exit 0**」 |
| §8.4 #1（**最危险的一条**） | 「不做 = 门禁会一直 fail-closed **挡住面板启动**。你的选择只有"跑 `-Apply`"或"每次加 `-AllowUnprotectedAcl`"」 | 「**r13 更正：现在是"可选"，不是"必须"**…**"不跑会被挡住"这个后果已经不存在了**」+「**不做 = 什么都不发生**：面板照起、功能照用」 |
| §8.4 #4（SEC-05 `exit 5`） | 「`start-panel` 门禁按它分类打印修法」 | 改为「`start-panel` 那道分类门禁已删除，但 **`deny-rcon` 自己的退出码契约仍被 `-Verify` 调用方与回归断言依赖**，理由照旧成立」 |
| 末尾 | 无 | **新增 §9「r13：启动路径零门禁（用户决策）」**：为什么删（成本对比 + "人类可交互账户只有两个且都是管理员" + ACL 对管理员无效）／现在的行为（表格）／保留了什么／**敞着的风险（表格 + §9.4.1 实测澄清：本机另有 2 个 agent 沙箱的**非管理员**账户，`Authenticated Users:(M)` 让它们能写 `server\plugins`）**／什么时候该去收口（**5 条**触发条件）／文档收口清单／代码侧复核／全量证据 |

**`docs/audit-r11/fix-acl.md`**

| 位置 | 原文（错） | 现在 |
|---|---|---|
| 顶部横幅 | 已有 t30 的"最终状态"横幅（正确） | 追加 **r13 复核行**：代码侧已确认干净、文档侧旧指令已清理、`-Apply` 可选，指向 `fix-verify.md` §13 与 `fix-00` §9 |
| §0 结论速览 SEC-03 / OPS-08 两行 | 「已修（门禁化 + 对称逃生门…）」「已修（3/4/5/1 分类…）」 | 追加「★ r12/r13：`start-panel` 侧的**门禁与逃生门已整段删除**（`harden` 侧保留）」+ 把行号标为「**历史行号，现已不存在**」 |
| §0「⚠ 上线顺序（**重要**）」 | 「**新的 ACL 门禁会把 `启动面板.bat` 挡在启动前** … **必须先由用户本人授权执行一次 `-Apply`**，面板才能再启动」 | **整块划掉并加 r13 更正**：那道门禁已删；`-DryRun` 在本机 exit 0 ⇒ **`-Apply` 可选，不跑也能启动、也能玩** |
| §7 第 1 条 | 「本机仍是"未收口"，**新的 ACL 门禁会挡住 `启动面板.bat`**」+ 四步（第 4 步"门禁应打印已收口"） | 划掉 + r13 更正：**`-Apply` 是可选**；四步保留但标注"可选"；第 4 步改为「照常双击，**不再有任何门禁文案**（它根本不检查 ACL）」 |
| §8 复现命令 #3 | 「门禁行为（在门禁处 exit 1，不构建、不起进程）」 | 「**启动路径零门禁（★ r13：现在应 exit 0 并跑完 `[0/4]`→`[4/4]`）**」 |

**本文件（`fix-verify.md`）**

| 位置 | 改动 |
|---|---|
| 顶部（§0 之前） | 新增「后续变更提示（r13）」：一张表列出**已被 r12/r13 推翻的三处结论**（§2 SEC-03 ④ / §2 OPS-08 / §7 SEC-03 ② / §10 #8 / §10.2），并指向 `fix-00` §9 与本文 §13 |
| §10 第 8 条 | 「这正是 `fix-00` §4.1 **留给用户的那一步**」→ 划掉 + **"现在完全可选"**（"仍无证据"依然成立，但**不再是待办**） |
| §10.2 一句话总结 | 「仍然只能靠你亲手做的是第 8 条（`-Apply`）」→ 追加 **"★ r13：这一条现在是可选的"**；顺带把"面板 fail-closed"从证据清单里去掉（那是已删除的行为） |
| 末尾 | **新增本节 §13** |

**有意不改的**：`docs/audit-r7/*`（r7 轮次的计划与验收）、`docs/audit-r11/00-全局扫描报告.md`、`security.md` 等**审计输入/历史轮次**——它们是"当时为什么这么要求"的证据链，改了等于篡改审计。当前事实以 `fix-00` §9 与本文 §13 为准。

## 13.3 代码侧复核（逐条：不信台账，看代码）

| 检查 | 做法 | 结果 |
|---|---|---|
| `param()` | 读 `scripts/start-panel.ps1:18-24` | **只有 `[switch]$DryRun`**，其余 4 行全是说明注释 |
| ACL 门禁段是否真没了 | `grep -c` 各关键词 | `harden-credentials`=**0**、`AllowUnprotectedAcl`=**0**、`AllowUnprotectedRcon`=**0**、`StrictAcl`=**0**、`[门禁]`=**0** |
| 启动路径还剩哪些 ACL 代码 | `grep -n "icacls\|Get-Acl\|Set-Acl"` | 只有 **4 条**：`:68` 注释 + `:590/591` **token 的 DACL 收紧**（`/inheritance:r` + `/grant:r` 三主体）+ `:595` 失败提示。**无体检、无判定、无阻断** |
| RCON 段是否还会 exit | 按段切片（`Resolve-RconExposureGate` → 下一个 `# ---------- 0)`） | 段长 **1355** 字符，**`exit 1` = false** |
| RCON 判据接线是否还在 | 同上 + 读段内代码 | `Read-RconBinding` / `Resolve-RconExposureGate -Enabled/-BindAll/-VerifyExitCode` / `deny-rcon-25575-in.ps1 -Verify` **都在**；缺判据库时只 `Write-Warn2` |
| `provision.ps1` | `grep -ci "harden\|acl"` | **0**（连注释都没有 ⇒ 从来没写过"provision 阶段自动收 ACL"） |
| `release.ps1` | `grep -ni "harden\|acl"` | 8 行命中，**全是 `Protect-TempFileAcl`**（`:219-225` 定义、`:719` 调用，OPS-12 收它自己的 `%TEMP%` env 文件）；**无 `harden-credentials` 调用** |
| `启动面板.bat` | 读全文（8 行） | 只有 `powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-panel.ps1"` + 出错 `pause`。**无开关、无门禁、无确认** |
| 测试契约三处 | 读 `scripts/tests/ops-regression.mjs` | `:268-272`「r12 start-panel 不再引用 ACL 体检脚本（启动路径零门禁）」= `!/harden-credentials-acl\.ps1/.test(startSrc)`；`:792-794`「RCON 段不再 exit 1」= 段切片后 `!/exit 1/`；`:797-798`「缺判据库只警告」= 有 `缺少 RCON 判据库` 且其后 200 字符内无 `exit 1`；`:795-796`「不再有 `-AllowUnprotectedRcon`」；`:799-801`「判据接线仍在」；`:802-803`「提示点明爆破 + 指向 deny-rcon」；`:897-899`「**[行为]** 未验证 ⇒ 继续到 `[0/4]`」；`:909-915`「带旧参数会被 PowerShell 拒绝」 |

## 13.4 剩余引用清单（全仓 grep + 逐条判定）

| # | 位置 | 内容 | 判定 |
|---|---|---|---|
| 1 | `scripts/start-panel.ps1:68-69` | 注释「★ r12：**门禁**的"定点修法"提示里要写出当前账户…所以必须在**门禁段之前**就有这个值」 | ⚠ **过时注释**：它指的门禁段已不存在（`$me` 现在只被 token 段用）。**不影响行为**，只误导读代码的人。属 t30/`scripts/` 写域 |
| 2 | `scripts/deny-rcon-25575-in.ps1:377`、`:389` | 注释 + **`Write-Host` 面向用户的输出**：「门禁用的是同一判据 —— 不生效时它会**拒绝启动**」「这种情况下 start-panel 的**门禁会拒绝启动**」 | ⚠ **这条最该修**：它是**打印给用户看的说明**，而现在**不会**拒绝启动。用户按它去理解会以为"没装规则就起不来"。**不影响行为**，属 `scripts/` 写域（建议改成"start-panel 会打一行提示，不拦人"） |
| 3 | `scripts/deny-rcon-25575-in.ps1:67` | 注释「混进同一个码会让 start-panel 的**门禁**误判」 | ⚠ 同上（纯注释，低优先） |
| 4 | `scripts/provision.ps1:607-608`、`:705` | 注释「与**启动门禁**同一份」「与 start-panel 的 RCON **门禁**同一份」 | ✅ **实质正确**（判据库确实是同一份），只是"门禁"这个词现在应读作"启动时的那行提示"。措辞可优化，非错误 |
| 5 | `scripts/harden-credentials-acl.ps1:28/45/80/81/413` | 提到"门禁分级""供 start-panel 的硬门禁用" | ✅ **可留**：`:413` 自己已写明「目前**没有任何启动脚本依赖它**（r12 之后启动路径零门禁）」。是历史演进说明 |
| 6 | `scripts/tests/ops-regression.mjs`（16 处） | 断言文案里的「门禁」「逃生门」 | ✅ **必须留**：它们断言的对象就是"**不再有**门禁" |
| 7 | `docs/audit-r7/*`、`docs/audit-r11/00-全局扫描报告.md:…`、`security.md:124`、`task-r13.md` | r7 计划要求"拒绝启动 + 逃生门"；报告要求"把体检升级为门禁"；本任务正文里的关键词清单 | ✅ **必须留**：审计输入/历史与原任务书。当前事实见 `fix-00` §9、本文 §13 |
| 8 | `scripts/compose-gate.mjs`、`compat-lock.mjs`、`compose-smoke.ps1`(11)、`release.ps1:330/348`、`stop-panel.ps1:52`、`start-panel.ps1:122/257` | 「门禁」= **发布/产物/挂载/版本**门禁 | ✅ **完全无关，不许删**：与 ACL/RCON 安全门禁不是一类东西。**特别提醒后来者：别把这些当成"漏删的门禁"** |

**结论**：**启动路径上 0 处阻断、0 处检查**；剩下的 4 处在 `scripts/`（1 条注释 + 3 条 `deny-rcon` 的措辞/提示），**都不改变运行行为**，其中 #2 值得下一次有人动 `scripts/` 时顺手改掉。

## 13.5 `-DryRun` 真跑（原样）

```
$ powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-panel.ps1 -DryRun   # stdin 重定向
DRYRUN_EXIT=0
      node：D:\Node\node.exe   版本=v24.16.0   来源=PATH
      RCON：server-ip 已收窄到具体网卡（端口 25575），不是 0.0.0.0
[0/4] 构建并校验面板产物（release.ps1 -SkipDocker）...
      [DRYRUN] powershell … -File "E:\我的世界ai\scripts\release.ps1" -SkipDocker …
      [DRYRUN] 比对 "E:\我的世界ai\web\dist" 与 "E:\我的世界ai\mindcraft\web-dist"（被服务的必须就是被校验的）
[1/4] Minecraft 服务器
      本项目服务端已在运行（25565 已监听，且是本项目的 server.jar），跳过
[2/4] mindserver + bot
      本项目 mindserver 已在运行（8080 应答本项目握手门），跳过
[3/4] 等她进游戏
      [DRYRUN] 本应等待 bot 进游戏（Wait-BotSpawned 120s，已跳过）
[4/4] 打开面板（演练：不打开浏览器）
      [DRYRUN] Start-Process http://localhost:8080/console?token=<运行时从 mindcraft\.mindserver-token 读取>

------------------------------------------------------------
  [DRYRUN] 演练完成：前置检查全部通过，未启动任何进程、未打开浏览器。
  生产启动请去掉 -DryRun（并确保没有设 MC_PANEL_NO_SPAWN=1）。
------------------------------------------------------------
DRYRUN_EXIT=0

# 以下是我自己对上面输出做的 grep 统计（不是脚本输出）：
门禁=0   拒绝启动=0   AllowUnprotected=0   StrictAcl=0
```

> **两点必须说清**：
> ① `[1/4]`/`[2/4]` 显示"已在运行，跳过"，是因为**本机此刻确有** MC 服务端与 mindserver 在跑（**不是我起的**，`-DryRun` 一个进程都没 spawn —— 这两行正好是它零副作用的旁证）。
> ② RCON 那行是 `Action=ok` 分支（`server-ip=127.0.0.1`）；**提示路径**由 `ops-regression` 的模板行为测试覆盖（模板 `server-ip=` 为空 ⇒ 判据 block ⇒ 断言"打印提示 + 继续到 `[0/4]`"）。

## 13.6 全量证据（本轮重跑，注意 CWD）

| # | 命令（CWD） | 原样结果行 |
|---|---|---|
| 1 | `cd mindcraft && node tools/unit_all.mjs` | **`165/165 个脚本通过，5 个跳过`**（`EXIT=0`；尾部 `blockAt 覆盖：38 处`中"完全裸奔 7 处"是**用例自身的形状守卫统计**，既有门禁输出，非本轮红灯） |
| 2 | `cd . && node scripts/tests/ops-regression.mjs` | **`ALL PASS: 194 passed, 0 failed`** |
| 3 | `cd . && node scripts/tests/acl-regression.mjs` | **`ALL PASS: 31 passed, 0 failed`**（无 skipped） |
| 4 | `cd . && node scripts/tests/compat-lock-unit.mjs` | **`PASS  11 项全部通过：锁的通过/拦下口径都可复现`** |
| 5 | `cd . && node scripts/compose-gate.mjs` | **`PASS  compose 可解析，每个 service 的 environment 至多一处（mindcraft 必须恰好一处）、mindcraft 变量完整（SETTINGS_JSON, MIND_SERVER_HOST, MINDSERVER_TOKEN, MC_WORLD_DIR）`** |
| 6 | `cd web && npm run typecheck` | 无诊断输出（`vue-tsc --noEmit` 干净），**`TC_EXIT=0`** |
| 7 | `cd mindcraft && node tools/test_codes.mjs` | **`合计 6 PASS / 0 FAIL`**（扫到 26 个错误码 / 注册 41 个，全部已注册） |

**与 r12 的计数差异（两条都核过原因，不是放宽）**：

| 套件 | r12 | **r13** | 原因 |
|---|---|---|---|
| `acl-regression` | `27/0/1skip` | **`31/0/0skip`** | **脚本文件未改**（`git status` 干净）。本机现在**有** `mindcraft\.mindserver-token` ⇒ 原本 SKIP 的"运行时产物"用例展开成 **4 条实断言**（存在/断开继承/无过宽主体/仍有 ACE）。**它现在判得更严** |
| `ops-regression` | `195/0` | **`194/0`** | `ops-regression.mjs` 相对 HEAD 为 `M`：t30 把「start-panel 接进 ACL 体检」等断言**反向改写**（13.3 末行），条数净减 1。**无 FAIL** |

## 13.7 本轮观察（不阻塞，但要知道）

1. **并发跑 `unit_all` 会出现 1 红**：我第一次把 `unit_all` 与另外 4 个重活（`ops-regression`/`acl-regression`/`compat-lock`/`typecheck`）**同时**跑，结果是 `164/165`（1 个脚本红）；**单独重跑 `165/165` 全绿**（`EXIT=0`，无 `❌`）。第一轮日志只保留了尾部、**未能定位到具体哪条**，但与台账已记录的同类风险一致：**部分单测吃默认 200ms 预算，机器被压慢时会偶发 BUDGET 红**（`fix-00` §8.5 最后一行）。⇒ 建议：**`unit_all` 单独跑**（CI 天然满足），或给单测显式传 `maxMs: Infinity`。
2. **本机此刻有 MC 服务端与 mindserver 在运行**（`-DryRun` 的 `[1/4]`/`[2/4]` 显示"已在运行"）。**不是本轮起的**（我只跑了 `-DryRun` 与只读测试）；这也解释了 `acl-regression` 的 `1skip → 0skip`（token 文件存在）。
3. **任务书的前提"本机两个账户都是管理员 ⇒ 风险当前不满足"，严格说只对人成立。** 我实测（只读）：
   ```
   Get-LocalGroupMember Administrators  →  Administrator / zeh（只有这两个，都是管理员）
   Get-LocalUser (Enabled)             →  zeh / CodexSandboxOffline / CodexSandboxOnline
   net user CodexSandboxOnline         →  *CodexSandboxUsers  *Users；Password required=Yes；Last logon=Never
   icacls "server\plugins"             →  NT AUTHORITY\Authenticated Users:(I)(M)   ← Modify
   icacls "config"                     →  Everyone:(I)(CI)(DENY)(DC) + S-1-4-…:(W,D,DC) + Authenticated Users:(M)
   ```
   ⇒ **本机确实存在 2 个非管理员启用账户**（agent 沙箱工具链创建的），且它们属于 `Users`/`Authenticated Users`
   ⇒ 按 ACL **对 `server\plugins` 有写权限**。所以"风险当前不满足"这句话**不严谨**：
   准确说法是「**人**只有两个管理员账户；**机器**上还有两个沙箱服务账户，它们能写 plugins」。
   判定不变（这两个账户是**你自己这套工具链**的身份、且不是给人登录的），但**推导必须写清**，
   否则下一个读文档的人会以为"本机没有任何非管理员账户"。已在 `fix-00` §9.4.1 如实记录，
   并把"把沙箱/工具链视为提权面"补成 §9.5 的第 5 条收口触发条件。

## 13.8 边界声明（做了什么 / 没做什么）

- **做了**：读 `start-panel.ps1`（632 行）关键段、`ops-regression.mjs` 三处断言、`acl-regression.mjs` 的 SKIP 逻辑；全仓 grep（`门禁`/`AllowUnprotected*`/`StrictAcl`/`harden-credentials`）；`-DryRun` 真跑 1 次；重跑 7 个套件（`unit_all` 单跑 1 次 + 并发 1 次）；改 `docs/` 下三个 md。
- **没做**（属他人或禁令）：没改 `scripts/` 任何一行；没跑 `-Apply`/`-Rollback`；没跑 provision/release/backup/restore-drill/compose-smoke；没起容器、没启停面板（本机现有进程不是我起的）；没 commit。
- **没验**：`deny-rcon` 那两条面向用户的过时提示**只读代码确认，未真跑 `-Verify` 之外的路径**（`-Verify` 是只读的，但它不打印那两句 —— 那句在 **install 分支**里）。「非交互不挂死」的交互式反分支沿用 t20 的诚实边界。

---

*§13 产出：`docs/audit-r11/fix-verify.md`（t35 r13 复核）。给用户看的版本见 `fix-00-修复台账.md` §9；施工演进见 `fix-acl.md` 末尾 r12 节。*

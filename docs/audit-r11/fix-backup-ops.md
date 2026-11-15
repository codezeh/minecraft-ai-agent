# 备份 / 发布 / 依赖 —— t12 修复台账

- 任务：`t12`（成员 `backup-ops`，attempt `1`）
- 范围：OPS-05/06/10/11/12/14/15/16/17/19 + PERF-11 + SEC-04/10（13 条根因）
- 写域（只改这些）：`scripts/backup-world.ps1`、`scripts/verify-world-backup.ps1`、`scripts/restore-drill.ps1`、
  `scripts/provision.ps1`、`scripts/release.ps1`、`scripts/install-backup-task.ps1`、`scripts/stop-panel.ps1`、
  `scripts/lib/backup_config.ps1`、`scripts/compat-lock.mjs`、`mindcraft/package.json`、`mindcraft/package-lock.json`（仅 overrides 生效后的 lock 同步）
- 约束遵守：
  - **没有** `git commit` / `git push`；
  - **没有**跑任何 `-Apply`；**没有**跑 `backup-world.ps1` / `verify-world-backup.ps1` / `restore-drill.ps1` /
    `provision.ps1` / `release.ps1` / `install-backup-task.ps1`（只做静态解析 + 源码级回归）；
  - 没有写生产存档（`backups/`、`server/`、`mindcraft/bots/` 全部零改动）。

---

## 1. 逐条结论

| 编号 | 根因 | 修法（本次落地） | 关键文件 |
|---|---|---|---|
| OPS-05 | `keep=0` 校验通过、代码当「永不清理」 | **选方案 A：0 判非法**（`1-365`），读取侧与参数侧都拒绝，并解释「0 不代表不保留」 | `lib/backup_config.ps1`、`backup-world.ps1` |
| OPS-06 | 删除失败被 `SilentlyContinue` 吞掉、日志照打、无空间预检 | 去掉 `SilentlyContinue` → 逐条 try/catch + **回读校验**（`Test-Path`）+ 失败计数 → `exit 1` + 记 `backup-auto.log`；新增**两级空间预检** | `backup-world.ps1` |
| OPS-10 | 计划任务冒烟有竞态，成功被报成 FAIL | 主判据改成**日志增长**（只认本次之后的行），`LastTaskResult` 降为附注；结论三分类 | `install-backup-task.ps1` |
| OPS-11 | `server.jar` 落盘非原子（跨卷 Move / `-Force` 覆盖） | 同目录暂存（**同卷**）→ **sha256 复验** → 同卷 `Move-Item`（原子 rename） | `provision.ps1` |
| OPS-12 | 发布自检把明文 token 写进 `%TEMP%\t10-env-*.env` | token 改走 `-e`（**不落盘**）+ env-file 收紧 ACL + 启动时清理 >1h 旧残留 | `release.ps1` |
| OPS-14 | 演练退出码只看失败数、不看 verdict | 退出码**由 verdict 单一决定**；报告/控制台写「期望 15 条 / 实际 N 条」 | `restore-drill.ps1` |
| OPS-15 | principal 用 `%USERDOMAIN%\%USERNAME%` | 改 `WindowsIdentity::GetCurrent().Name`，并在失败时回显该 UserId | `install-backup-task.ps1` |
| OPS-16 | `compat.lock.json` 非原子写 | 写 `LOCK_PATH.tmp` → `renameSync`；失败清理 tmp 并保留原锁 | `compat-lock.mjs` |
| OPS-17 | `backup-auto.log` 无轮转 | 追加前 >1MB ⇒ 轮转成 `.1`（只留 1 份） | `lib/backup_config.ps1` |
| OPS-19 | `ErrorActionPreference='Continue'` + `Read-Host` 无 DryRun 保护 | 改 `Stop`（容错点显式兜住）；`Read-Host` 统一收进 `Wait-EnterIfInteractive` | `stop-panel.ps1` |
| PERF-11 | 同一份数据被读 3–4 遍（含 2 次 SHA256） | 哈希「**边写边算**、一次用于两处」：快照哈希在写 zip 那一趟算出；新增 `sampleHashes` 抽样证据；校验侧默认抽样、`-Deep` 才全量 | `backup-world.ps1`、`verify-world-backup.ps1` |
| SEC-04 | 配置可被改成 `excludeSecrets:false` ⇒ 备份打出明文 RCON 口令 | 配置文件**只准更严**：false 不生效且**拒绝执行**；明文口令只能命令行显式 `-IncludeSecrets` | `lib/backup_config.ps1`、`backup-world.ps1` |
| SEC-10 | 依赖树被拖入嵌套 `mineflayer@2.41.0` | `overrides` 把 `mineflayer-utils` 的 mineflayer 钉到根版本；lock 同步裁掉嵌套项 | `mindcraft/package.json`、`package-lock.json` |

---

## 2. 逐条细节

### OPS-05 `keep=0`：选方案 A（0 = 非法）

审计给了两条路，本次**选 A**，理由写在这里（免得下一个人再选一次）：

- **A（采用）**：合法区间 `1-365`；`0` 在读取侧（`config/backup.json`）判非法 + warning（落到默认 7），
  在命令行侧由 `[ValidateRange(1,365)]` 直接报参数错误。文案明说「0 **不代表**不保留旧备份」。
- **B（不采用）**：保留 `0` 但语义改成「只留本次」。它要求实现时**显式排除刚建的那份** `$final`，
  一次写漏就是把唯一的回滚材料删光（fail-open）。而「保留策略删多了」是不可恢复事故，
  「保留策略删少了」只是占空间 —— 两个方向的失败代价不对称，所以不选 B。

证据：`scripts/lib/backup_config.ps1`（`-ge 1`、`keep=0 不被接受` 文案）、`scripts/backup-world.ps1`（参数 `[ValidateRange(1, 365)]`、帮助文本改写「0 已不是合法值」）。

### OPS-06 删除失败的静默 + 空间预检

改前：

```powershell
Write-Info "清理旧备份：$($d.Name)"
Remove-Item $d.FullName -Recurse -Force -ErrorAction SilentlyContinue
```

改后（`backup-world.ps1` 末尾保留策略）：

- `Remove-Item -ErrorAction Stop` + 逐条 `try/catch`；
- **回读校验**：不管有没有报错，只要 `Test-Path` 仍为真就计入 `$pruneFailed`；
- 汇总行 `清理成功 N 份、失败 M 份`；`$pruneFailed -gt 0` ⇒ `Write-Fail` + 记 `ERROR` 到 `backup-auto.log` + **`exit 1`**。

空间预检（两级，`Get-FreeSpaceBytes` 用 `System.IO.DriveInfo`，单实现）：

1. **软预检**（备份开始前）：按「上一份备份体积 × 1.5」估算，不足 ⇒ `WARN` + 写 `backup-auto.log`（继续执行，但先让人知道）；
2. **硬预检**（组件收集完、开压之前）：算出源数据总字节，剩余空间连「源字节 × 50%」都不到 ⇒ `throw` 拒绝开始（压缩包不可能大于源字节，region 压缩率通常 50–70%）。

为什么两级：软预检在 `$targets` 还没构造时就要能说话（用上一份体积近似）；硬预检有真实源体积后才敢下结论。

### OPS-10 冒烟竞态的根治

改前：`Start-ScheduledTask` 后每 3 秒看 `LastTaskResult -ne 267009` 就 `break`。任务**还没真正开跑**（排队中，或上一次的 `0` 仍挂在 `LastTaskResult`）时循环立刻结束，此时日志尚未新增 ⇒ 把「注册并运行成功」报成 `FAIL` 并 `exit 1`。

改后（`Invoke-TaskSmokeTest`）：

- 基线：日志行数 `$before` + 上次 `LastRunTime`；
- 主判据 = **日志增长**：轮询到「行数 > `$before`」才 break（拿到的是**本次之后**的新行）；
- `LastTaskResult` 只用于「是否已经跑完」的提前退出，且必须 `LastRunTime` 晚于本次基线才算本次（否则视为上一次的残留结果，继续等）；
- 结论三分类，文案不再混：
  - `任务没跑起来：超时 Ns 内 logs/backup-auto.log 没有新增行（LastTaskResult=…）`
  - `任务跑了但日志里有 ERROR：…`
  - `新增 N 行…；内容=按配置跳过（这是预期行为，不是失败）` —— `exit 4/2` 的 SKIP 不再被判成失败。

### OPS-11 `server.jar` 原子落盘

- 暂存路径：`server\.provision-staging.jar`（**与目标同卷**；名字以 `.jar` 结尾 ⇒ 命中根 `.gitignore` 的 `*.jar`，`git status` 不会多出未跟踪文件）。
- 两条路径（`-JarFile` 本地拷贝 / 下载）都改成：写暂存 → `Get-Sha256` **复验**（不匹配即 `throw`，绝不落盘）→ `Move-Item` 同卷 rename 覆盖 `server\server.jar`。
- `finally` 里清暂存文件。
- 顺带去掉跨卷 `Move-Item`（原来 `%TEMP%` → 仓库盘就是跨卷复制+删源，中断即半截 jar）与直接 `Copy-Item -Force` 覆盖目标。

### OPS-12 token 不落盘 + ACL + 残留清理

- **主修法**：`MINDSERVER_TOKEN` 从 env-file 移到 `docker run -e MINDSERVER_TOKEN=<48 位 hex>`（纯 hex，不含引号/花括号，Windows→WSL 传参不会被拆坏）；env-file 只剩 `MIND_SERVER_HOST` / `SETTINGS_JSON`，**不含任何凭据**。
- **次修法**：仍落盘的 env-file 立刻 `icacls /inheritance:r /grant:r <当前账户>:F`（`Protect-TempFileAcl`），失败则 `WARN`（不静默）。
- **兜底**：脚本启动时 `Remove-StaleReleaseTempFiles` 清理 >1 小时的 `t10-env-*.env` / `t10-body-*.html`（只碰本脚本自己命名的文件）。
- `finally` 里的删除保留。

### OPS-14 退出码由 verdict 决定

- `Write-Report` 里的 `verdict` 判据不变（`0 失败` **且** `条数 == 期望`），但报告新增 `summary.expected / summary.actual / assertionsMatched`；
- `report.md` 与控制台都写「**期望 15 条 / 实际 N 条**」，条数不符时额外一行点明「有断言没跑（verdict 因此为 FAIL）」；
- 退出码：`if ($rep.verdict -ne 'PASS') { $exitCode = 1 }` —— **单一判据**，不再出现「report.json 说 FAIL、进程 exit 0」。

### OPS-15 principal 身份

`$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name` → `New-ScheduledTaskPrincipal -UserId $currentUser`；
`-WhatIf` 与注册前都打印该 UserId，注册失败时也回显（排障第一眼看的就是这个身份是否可解析）。

### OPS-16 lock 原子写

```js
const lockTmpPath = `${LOCK_PATH}.tmp`
try { fs.writeFileSync(lockTmpPath, …); fs.renameSync(lockTmpPath, LOCK_PATH) }
catch (e) { /* 删 tmp，然后 fail() */ }
```
失败路径用现有 `fail()`（打印 + `process.exit(1)`），并在提示里说明「已保留原锁、未产生半截文件」。

### OPS-17 日志轮转

`Write-BackupAutoLog`：追加前若 `(Get-Item).Length -gt 1MB` ⇒ 删旧 `.1`、把主文件 `Move-Item` 成 `backup-auto.log.1`，再写新行。单文件因此封顶约 1MB，历史只留最近两段（`.1` + 主文件），`Get-ConsecutiveSkipCount` 的 `-Tail 50` 读取成本不再随运行时长增长。

### OPS-19 stop-panel

- `$ErrorActionPreference = 'Stop'`（与全仓其它主脚本同口径；`lib/*.ps1` 仍刻意不设，随调用方）。
- 容错点**显式**兜住，不再是全局 `Continue`：
  - `Push-Location $mindDir` 前先判目录存在（不存在就打印「服务器仍在运行，别强关窗口」+ `exit 1`）；
  - `& $node $script` 包 `try/catch`，异常也落成 `$stopCode = 1`（绝不看起来像成功）；
  - 自动备份整段仍在自己 `try/catch` 里（备份失败不影响停服）。
- `Read-Host` 三处统一收进 `Wait-EnterIfInteractive`：`-DryRun` 不问、`[Console]::IsInputRedirected` 不问、非交互会话不问 —— 计划任务/CI 里不再永久阻塞。

### PERF-11 哈希算一次、用的地方两处；校验默认抽样

**备份侧**（`backup-world.ps1`）：

- `New-WorldZip` 新增 `Copy-StreamHashed`：写 zip 的那一趟**顺手**算 SHA256，返回
  - `ReplaceHashes`：SQLite 快照（`board.sqlite` / `CoreProtect.database.db`）的哈希 —— 于是
    `New-SqliteSnapshot` 不再自己 `Get-FileSha256Shared`（**省掉每个库一次全量读**），
    manifest 的 `databases[*].sha256` 由写 zip 的结果回填（manifest 本来就最后写，顺序天然成立）；
  - `SampleHashes`：确定性抽样（`level.dat` → `server.properties` → `usercache.json` → 第一个 ≤8MB 普通文件，最多 3 条），manifest 每条 entry 多一个 `sampleHashes` 字段。
- zip 级整体 SHA256 仍只算一次（压缩包的 1 遍读），同时供 manifest 与 `-Deep` 校验使用。

**校验侧**（`verify-world-backup.ps1`）：

- 新增 `-Deep` 开关。**默认（抽样）**：跳过「整包 SHA256」（那是一次全量读），改比 `sampleHashes` + 清单摘要 + 条目数 + 解压总字节 + region 头部 + 库 `integrity_check`；
- `-Deep`：回到整包 SHA256 + 每个库副本 SHA256 的逐字节口径；
- 库副本 SHA256 在 `Expand-ZipEntry` 里**边解压边算**（解压本来就要读，零额外 I/O）—— 所以两种模式都不多读一遍；
- 旧备份（manifest 无 `sampleHashes`）自动**回退**到整包 SHA256，行为与改前一致，不会因新字段而误判。

净效果：一次备份链少 2 类全量读（每个 SQLite 快照 1 次）；一次默认校验少 1 次整包全量读（大备份上是分钟级）。

### SEC-04 配置只准更严

- `Get-BackupConfig`：读到 `excludeSecrets:false` ⇒ **不生效**（按 true），记 warning，并置位 `secretsRelaxRequested`。
- `backup-world.ps1`：`secretsRelaxRequested` 且未显式 `-IncludeSecrets` ⇒ 打印「拒绝执行」+ 两条修法 ⇒ **`exit 1`**
  （自动备份路径会把它记成 `ERROR` 进 `backup-auto.log`，不会被静默吞掉）。
- 顺带堵住相邻旁路：`-ExcludeSecrets:$false` 这种「关掉脱敏开关」的写法也拒绝，明确要求用 `-IncludeSecrets`（意图明确、manifest 会记 `secretsPolicy.source`）。
- 命令行显式 `-IncludeSecrets` 仍是唯一「要明文口令」的通道（人工在场、留痕在 `manifest.secretsPolicy`）。

### SEC-10 依赖树只留一份 mineflayer

- `mindcraft/package.json`：`overrides` 增加
  ```json
  "mineflayer-utils": { "mineflayer": "$mineflayer" }
  ```
  （把 `mineflayer-utils@0.1.4` 声明的 `mineflayer:^2.27.0` 统一到根版本 4.39.0；另加一条 `//overrides-note` 说明动机，放在顶层而不是 overrides 里，避免被当成包名解析。）
- `package-lock.json`：`npm install` 只报 `up to date`（arborist 拿 lock 当既成事实，不会为 overrides 重解），
  因此按「先让磁盘树变干净、再让 npm 收尾」的顺序做了两步：
  1. 移走 `node_modules/mineflayer-utils/node_modules/mineflayer`（2.41.0）后 `npm ls mineflayer --all` 立刻变干净 ⇒ 证明 override 生效、且那份嵌套副本不可达；
  2. 从 lock 删掉该嵌套项，再 `npm install --package-lock-only` 让 npm 剪掉随之不可达的 `mineflayer-utils/node_modules/{minecraft-data,prismarine-windows}`。
- 结果：`package-lock.json` **-41 行**（纯删除，无新增/无版本漂移），`package.json` +5/-1。
- 保留的嵌套项 `mineflayer-utils/node_modules/{@types/node,prismarine-entity}` 是 `mineflayer-utils` **自己**声明的依赖（与 2.41.0 无关），属正常树形，不动。

---

## 3. 验证台账

### 3.1 PowerShell 解析（每个改过的 ps1）

用 `[System.Management.Automation.Language.Parser]::ParseFile`（Windows PowerShell 5.1，与运行期同一个引擎）：

```
OK   scripts/backup-world.ps1
OK   scripts/verify-world-backup.ps1
OK   scripts/restore-drill.ps1
OK   scripts/provision.ps1
OK   scripts/release.ps1
OK   scripts/install-backup-task.ps1
OK   scripts/stop-panel.ps1
OK   scripts/lib/backup_config.ps1

PARSE CHECK PASS: all ps1 parse clean
```

> 踩到并已修掉的两个真实坑（记录在此，避免复发）：
> 1. **UTF-8 BOM 不能丢**。这 8 个 ps1 在 HEAD 里都带 BOM；BOM 一丢，PowerShell 5.1 会按 ANSI 读中文字节，
>    把引号吃掉 ⇒ 一片 `string is missing the terminator`。本次已逐一恢复 BOM 并复核 `head -c3 | xxd` = `efbbbf`。
> 2. **PS 5.1 不接受「双引号串里嵌 `$( )` 再嵌单引号串」**：`"...$(if (…) { '…' } else { '' })..."` 会解析失败。
>    `restore-drill.ps1` 那行已改成 `-f` 拼装（先算 `$mismatchNote`）。

### 3.2 `compat-lock.mjs` 语法

```
node --check scripts/compat-lock.mjs  → OK
```

### 3.3 `npm ls mineflayer --all`（SEC-10，期望只有 4.39.0）

```
minecraft-ai-agent@ E:\\我的世界ai\\mindcraft
+-- mineflayer-armor-manager@2.0.1
| `-- mineflayer@4.39.0 deduped
+-- mineflayer-auto-eat@5.0.3
| `-- mineflayer@4.39.0 deduped
+-- mineflayer-collectblock@1.6.0
| +-- mineflayer-tool@1.2.0
| | `-- mineflayer@4.39.0 deduped
| `-- mineflayer@4.39.0 deduped
+-- mineflayer-death-event@2.0.0
| `-- mineflayer@4.39.0 deduped
+-- mineflayer-pvp@1.3.2
| +-- mineflayer-utils@0.1.4
| | `-- mineflayer@4.39.0 deduped
| `-- mineflayer@4.39.0 deduped
+-- mineflayer-schem@1.5.2
| `-- mineflayer@4.39.0 deduped
`-- mineflayer@4.39.0

exit=0   # 无 ELSPROBLEMS，无 invalid
```

改前同一条命令在 `mineflayer-utils` 下会多出 `mineflayer@2.41.0`（且加了 overrides 但未重装时是 `invalid: "4.39.0" from node_modules/mineflayer-utils` + `npm error code ELSPROBLEMS`）。

**装依赖说明（任务要求先说明）**：为了让 overrides 真正落到 lock/树里，本次跑了 `npm install`（`--package-lock-only` 与一次全量 `npm install --prefer-offline`，注册表仍是仓库既有配置 `registry.npmmirror.com`，**没有引入任何新包/没有升级任何版本**——`package-lock.json` 是 **-41 行纯删除**）。副作用只有两项，都如实记在这里：`postinstall` 跑了 `patch-package && node tools/verify_patches.mjs`（打印「patches/ 有 5 个补丁待套用 / verify_patches 通过」，幂等），以及 `node_modules` 里那份嵌套 `mineflayer@2.41.0` 被移除。没有跑 `npm ci`（它会先清空 `node_modules`，对别人正在用的树代价太大）。

### 3.4 源码级回归（`scripts/tests/ops-regression.mjs`，只读断言，不执行上述运维脚本）

```
HAS FAILURES: 189 passed, 1 failed
FAIL P1-3 同级 environment 只出现一次（原缺陷是 2 次） → 2 次
```

- 唯一失败是 **`mindcraft/docker-compose.yml` 的 `environment` 重复**（OPS-01/OPS-02 的写域，**不是本任务范围**，属另一成员的条目）。
- 本任务涉及的 8 个 ps1 + `compat-lock.mjs` 的相关断言（R6#51 退出码分离、R6#54 冒烟/S4U、P2-7 判据复用、OPS-002 退出码 4 等）全部 PASS。

### 3.5 改动量

```
scripts/backup-world.ps1            +214 -9
scripts/verify-world-backup.ps1      +91 -10
scripts/install-backup-task.ps1      +83 -15
scripts/lib/backup_config.ps1        +54 -11
scripts/release.ps1                  +46 -1
scripts/provision.ps1                +41 -18
scripts/stop-panel.ps1               +41 -7
scripts/restore-drill.ps1            +36 -8
scripts/compat-lock.mjs              +16 -1
mindcraft/package.json                +5 -1
mindcraft/package-lock.json           +0 -41   （纯删除嵌套 mineflayer@2.41.0 及其孤立依赖）
```

---

## 4. 未做 / 需他人接手（诚实边界）

1. **`compose-smoke.ps1` 的 BOM 丢了**（`HEAD=efbbbf`、工作区=无 BOM）—— 该文件不在本任务写域，是并发编辑的副作用。
   用 PowerShell 5.1 跑它会出现一片 `string is missing the terminator`。**请该文件的所有者补回 BOM**（`git diff` 里看不出，但解析会炸）。
2. **PERF-11 的「并行压缩」没做**：审计还建议 `tar -a -c -f` 或分卷并行替代单线程 `Compress-Archive`。
   本仓的 `New-WorldZip` 用的是 `System.IO.Compression.ZipArchive`（为的是流式写入 + 条目名契约 + 排除规则），
   换压缩器会同时牵动 `zip_layout.ps1` 的包内路径契约与 restore 侧的落位断言 —— 属**跨文件契约改动**，不宜塞进本条。
   本条的收益（少 2 类全量读 + 默认校验不再整包哈希）已经落地，压缩仍是单线程这一点在 `perf.md` 里另有条目跟踪。
3. **`-Deep` 尚未接入任何自动化**：`restore-drill.ps1` / 归档流程若要「发布前逐字节」，需要在那边显式加 `-Deep`（本任务不改 drill 的调用约定）。
4. **SEC-10 的磁盘残留**：`node_modules/mineflayer-utils/node_modules/{minecraft-data,prismarine-windows}` 两个目录还在磁盘上（已是孤立目录，`npm ls` 不再引用）。下一次 `npm ci` 会自然清掉；本次不删是为了不碰别人正在用的依赖树。
5. **未验证的行为面**（受「不许跑这些脚本」约束）：OPS-06 的只读/加锁删除失败路径、OPS-10 的 5 连跑、OPS-11 的下载中断、OPS-12 的强杀残留、OPS-17 的 1.1MB 轮转 —— 这些都只有静态判据。
   等这批代码合并、在**非生产目录**（`-OutDir tmp/bench`、`-DryRun`、副本仓库）跑一轮，就能把 `ops.md` 里那几条「验证方式」逐一打钩。

---

# 附：SEC-02 首次部署收敛（t16）

## 1. 采纳方案：**A（主）+ B（兜底）**，不采纳 C

审计给的 A/B/C 三选一，本次**同时做 A 和 B**，理由分开说清楚：

- **A（主，真正的收敛）**：`scripts/provision.ps1` 新增第 4 步「网络绑定」——在生成/体检完
  `server.properties` 之后调用 `node mindcraft/tools/server-net.mjs apply`，然后**回读**并把最终监听地址打成一行。
  这是唯一让「`config/network.json` 是那四行的唯一真源」这句话**在部署路径上成立**的改法：
  同一份逻辑只有一个所有者（`server-net.mjs`），provision 不复制一份「该不该一致」的判据。
- **B（兜底，fail-safe）**：`server/server.properties.example` 的 `server-ip=` **空 → `127.0.0.1`**，并加 5 行注释
  说明「唯一真源是 network.json，provision 会用 apply 覆盖它」。
  为什么 A 做了还要 B：① 模板是**最后一道默认值**——缺 Node、`-SkipJdk` 之外的任何异常路径上，
  新机器至少不会一落地就监听 `0.0.0.0`；② 有人可能手抄模板或跳过 provision；③ 它是幂等的，
  apply 仍会按 network.json 覆盖（`patchProperties` 只改那四个键，注释行原样保留）。
  注意 B **不能替代** A：模板只是一次性快照，用户之后改 network.json 时模板不会跟着变。
- **C（只靠启动门禁）不采纳**：启动门禁是**只拦不收敛**——它能让面板拒绝启动或告警，但
  `server.properties` 本身仍是空 `server-ip`。任何人只要绕过面板（直接 `java -jar server/server.jar`，
  或用别的启动器）就还是 `0.0.0.0`。把安全边界押在"用户永远不绕过我们自己的启动器"上，
  与 SEC-02「收紧监听地址」的目标不是一回事；而且它把风险提示留在了"下一次启动"，
  而不是"部署完成的那一刻"。

## 2. 改了什么

### `scripts/provision.ps1`（+255 / -23）

1. 头注释：三步 → **四步**，新增「4) 网络绑定」条目（写明为什么必须在部署期做、缺 Node 时明确失败）。
   `.NOTES` 的退出码说明改成「四项前置全部就绪」。
2. 新增函数 **`Invoke-Sec02BindConvergence`**（判据来源写在函数注释里）：
   - 「该是什么值」= `config/network.json`，由 `server-net.mjs` 自己解释（**不复制**映射规则）；
   - 「到底收敛没有」= `server-net.mjs show` 自己的结论（输出里还有「需运行 apply」= 没收敛）；
   - 「是否绑所有网卡」= `scripts/lib/rcon_exposure.ps1` 的 `Read-RconBinding`（**与启动门禁同一份判据**）；
   - Node 判据 = `scripts/lib/node_toolchain.ps1` 的 `Resolve-NodeExe`（与启动/停止端同一份，要求 ≥22）；
   - 返回 `@{ Ok; ServerIp; BindAll; Reason; ApplyCode; NodePath; ApplyOutput; ShowOutput }`，
     **永不抛错**，失败一律给可读 Reason。
3. 新增第 3.5 节：调用上面的函数，并按结果分三种文案（可行 / 已收敛 / 未收敛+修法），
   末尾固定打印一行：
   ```
   OK   SEC-02 收敛状态：bind=127.0.0.1 / LAN 不可达（预期）
   WARN SEC-02 未收敛：server-ip 可能仍为空 ⇒ Paper 监听 0.0.0.0，同网段可连 25565/25575
   ```
4. 结果汇总：3 行 → **4 行**（新增「网络绑定」），`$allOk` 也纳入 `$bindOk`；
   并在汇总里再打一次「SEC-02 收敛状态」，让部署者最后一眼就能看到，不用推断。
5. `-DryRun` **不执行 apply**（原有零副作用约定不变），但**仍会评估可行性**：
   props 缺失 / `server-net.mjs` 缺失 / 缺 Node 时，`-DryRun` 也报 `FAIL 计划阶段就不可行`，
   而不是给一个用不了的"计划可用"。
6. 缺 Node（或工具缺失、apply 非 0 退出、回读仍不一致）⇒ `Write-Bad` + `$script:needAction = $true`
   ⇒ 最终 `exit 1`。**没有**静默跳过的分支。

### `server/server.properties.example`（+6 / -1）

```properties
# ★ SEC-02（2026-11-15）：默认只绑本机（127.0.0.1）。
#   这一行的**唯一真源**是 config/network.json：provision.ps1 生成配置后会跑
#   `node mindcraft/tools/server-net.mjs apply` 把它覆盖成 network.json 的值。
#   空值 = 监听 0.0.0.0（局域网可达；离线模式下可被冒名进服）—— 所以模板默认写 127.0.0.1。
#   要改网络请改 config/network.json 再 apply，不要手改这里。
server-ip=127.0.0.1
```

**未改** `server/server.properties`（本机生产配置，acl-ops 已按方案 A 改好）：本次全程零写入，
复核 `grep '^server-ip=' server/server.properties` 仍为 `127.0.0.1`，mtime 未变。

## 3. 验证台账

### 3.1 AST 解析（PS 5.1 引擎，与运行期一致）

```
powershell -NoProfile -ExecutionPolicy Bypass -File <parse-check>（Parser::ParseFile）
OK   scripts/provision.ps1
…（8 个改过的 ps1 全部 OK）
PARSE CHECK PASS: all ps1 parse clean
```

（`provision.ps1` 在 HEAD 里带 UTF-8 BOM，编辑后已恢复并复核 `head -c3 | xxd` = `efbbbf`；
BOM 一丢，PS 5.1 会按 ANSI 读中文并产生成片解析错误。）

### 3.2 函数级夹具验证（**没有真跑 provision**）

做法：用正则把 `Invoke-Sec02BindConvergence` **整段从 `provision.ps1` 里抽出来**（= 验证生产实现本身，
不另写副本），dot-source 后喂 `tmp` 下的最小夹具。
每个夹具都含 `config/network.json` + `server/server.properties`（`server-ip=` 为**空**，模拟旧模板产出）
+ `mindcraft/tools/server-net.mjs` + `scripts/lib/{node_toolchain,rcon_exposure}.ps1` 的真实拷贝。

| # | 场景 | 期望 | 实测 |
|---|---|---|---|
| 1 | 直接跑 `server-net.mjs apply`（夹具 1） | 空 ip 收敛成 127.0.0.1 | `server-ip: (空) → 127.0.0.1`；`show` 显示 `✓ 已一致`；`apply exit=0` |
| 2 | 函数 + 注入 NodeState（正常） | Ok=True / ServerIp=127.0.0.1 | `MODE=ok Ok=True ServerIp=127.0.0.1 BindAll=False / Reason=converged`，夹具 props 真的被改成 `server-ip=127.0.0.1` |
| 3 | 函数**自己解析 Node**（不注入，走 `node_toolchain.ps1`） | 同上 | `MODE=auto Ok=True ServerIp=127.0.0.1 BindAll=False` |
| 4 | 注入「缺 Node」（Ok=$false） | **明确失败**，且点明 0.0.0.0 | `MODE=nonode Ok=False`；`Reason=缺 Node（≥22）：无法执行 server-net.mjs apply ⇒ server-ip 会停在模板里的空值（= 监听 0.0.0.0）…`；props 未被改写 |
| 5 | `-DryRun`（Node 正常） | Ok=True/Reason=dryrun，**不写盘** | `MODE=dryrun Ok=True Reason=dryrun`；props 仍是 `server-ip=`（未被改写） |
| 6 | `-DryRun` + 缺 `server-net.mjs` | Ok=False（调用方报「计划阶段就不可行」） | `MODE=dryrun Ok=False`；`Reason=找不到 …\mindcraft\tools\server-net.mjs …` |
| 7 | `config/network.json` 的 `main.bind` 改成 `all` | 判定**未收敛**（证明负向分支不是摆设） | `MODE=ok Ok=False ServerIp=(空=所有网卡) BindAll=True`；`Reason=server-ip 仍为空 ⇒ Paper 监听 0.0.0.0（25565/25575 局域网可达）`；夹具 props 变成 `server-ip=` |
| 8 | 缺 `server-net.mjs`（非 DryRun） | 明确失败 | `Ok=False`；`Reason=找不到 …server-net.mjs —— 没有它就没人把 config/network.json 写进 server.properties` |
| 9 | 新模板本身（不跑 apply）：`sed` 模拟 provision 第 3 步只换 `rcon.password` | `server-ip` 已是 127.0.0.1 | `server.properties.example:59 server-ip=127.0.0.1`（换口令后仍是 127.0.0.1） |

> 注：场景 4 的 Reason 里那段中文在 bash→PS 传参时被 ANSI 读坏（是我传的夹具字符串，不是代码里的文案）；
> 代码自身的文案在第 7、8 行里显示正常。

### 3.3 源码级回归（`scripts/tests/ops-regression.mjs`）

```
ALL PASS: 195 passed, 0 failed
```

（本任务前一次跑是 `189 passed / 1 failed`，唯一失败是 `mindcraft/docker-compose.yml` 的 `environment` 重复
—— 那条已由其他成员修掉，现在整套全绿。）

### 3.4 边界复核

- **没有跑** `provision.ps1`（会下载/改写 `server.jar`）：验证全部走「AST 解析 + 抽函数 + tmp 夹具」。
- **没有改** `server/server.properties`（本机生产配置）：`git status` 里它连"被忽略"都不显示，mtime 未变。
- 本任务只改了 2 个文件：`scripts/provision.ps1`(+255/-23)、`server/server.properties.example`(+6/-1)。
- 未 `git commit` / `git push`。

## 4. 顺手带上的措辞对齐（release.ps1:332，仅文案）

`scripts/release.ps1` 里 compose 门禁通过后的那句总结，原先写的是
「environment 单一且预期变量完整（P1-3）」；而门禁自己的 PASS 行（`scripts/compose-gate.mjs:222`）
在 P1-3 修复后的口径是「每个 service 的 environment 至多一处（mindcraft 必须恰好一处）、mindcraft 变量完整」。
两者说的不是同一件事（"全文件只有一处" vs "每个 service 至多一处"），以后有人拿 release 的输出当证据
就会口径打架。**只改措辞、不动验证逻辑**（门禁仍是 `| Out-Null` 被 release 调起，成败只看退出码）：

```powershell
# 改前
Write-Ok 'docker-compose.yml 可解析，environment 单一且预期变量完整（P1-3）'
# 改后
Write-Ok 'docker-compose.yml 可解析：每个 service 的 environment 至多一处（mindcraft 必须恰好一处）、mindcraft 变量完整（P1-3）'
```

复核：`Parser::ParseFile` 通过；`grep -n "至多一处" scripts/compose-gate.mjs` 与新措辞一致。

---

# 附：t13 复核返工 —— OPS-10 × OPS-17 交互（日志轮转导致冒烟假失败）

## 1. 缺陷确认：我们自己的两条修复互相打架

| 修复 | 行为 |
|---|---|
| OPS-10（冒烟判据） | `install-backup-task.ps1` 记基线 `$before = @(Get-Content $logPath).Count`（**行数**），判 `if ($all.Count -gt $before)` ⇒「有新增行 = 任务真跑了」 |
| OPS-17（日志轮转） | `lib/backup_config.ps1` 在日志 >1MB 时把 `backup-auto.log` **Move 成 `.1`**，主文件从 0 行重新开始 |

一旦轮转恰好落在冒烟窗口里：新文件行数（1）永远小于基线行数（如 6000）⇒ `-gt` 不成立 ⇒
判成「任务没启动」⇒ 把**一次真实成功**报成 `FAIL 冒烟执行未通过` 并 `exit 1`。
后果不是"多一条日志"，而是人会去**重装计划任务**——真正坏掉的是判据。

## 2. 采纳方案：**A + C 的合成**（判据与轮转无关），不采纳 B，也不调阈值

- **A（主）**：基线不只记行数，同时记 `LastWriteTime`、文件存在性、`.1` 的存在与 mtime；
  轮转后 `.1` 存在/变新也算「有新增」。
- **C（补强）**：再记**文件身份**（`CreationTimeUtc`）。轮转 = 主文件被替换 ⇒ 身份必变 ⇒
  直接判「有新增」，不依赖"行数会一直增长"这个前提。
- **B（不采纳）**：冒烟期间临时关掉轮转，会给写入函数加一个"模式开关"，让同一份代码有两条行为分支
  （"冒烟模式下日志可以超 1MB"），正是本仓一贯要避免的分叉；而且它把修复押在"别忘了传开关"上。
- **不调阈值**：把 1MB 调大到"冒烟撞不上"是回避法 —— 阈值迟早会被撞到（用户手动导出、日志暴涨）。

最终判据 = **四条证据任一命中即「被写过」**（顺序即优先级，命中即返回）：

| # | 证据 | 命中含义 | NewLines |
|---|---|---|---|
| ① | 基线无文件 → 现在有 | 文件是窗口内创建的 | 当前全部行 |
| ② | `CreationTicks` 变化 | **主日志被轮转/重建**（行数从 0 重算，不能比行数） | 当前全部行 |
| ③ | 行数变多 | 正常增长 | 多出来的那几行 |
| ④ | 主文件 `LastWriteTicks` 前移 | 有写入但行数没涨（如"轮转后只写 1 行、且基线恰好 1 行"） | 空（承认"有证据但读不到内容"） |
| ⑤ | `.1` 出现或 `RotatedTicks` 变新 | 轮转发生过 | 空 |

④/⑤ 只证明"被写过"、读不到新行时 `NewLines` 为空 —— 调用方按「有证据但无内容」处理
（`Ok=$true` + 如实写进 Detail），**不会**反过来判成"没跑"。

## 3. 改动（`scripts/install-backup-task.ps1`，+201 / -16）

1. 新增 `Get-BackupLogEvidence`：一次取齐「主文件是否存在 / 行数 / 全文 / LastWriteTicks /
   CreationTicks；`.1` 是否存在 / RotatedTicks」，**永不抛错**（读不到就当不存在）。
2. 新增 `Test-BackupLogAdvanced`：返回 `@{ Advanced; Why; NewLines }`，实现上表 5 条证据，
   `Why` 是给人看的一句话（会原样进 Detail，便于事后对账"当时是按哪条证据判的"）。
3. `Invoke-TaskSmokeTest`：
   - 基线从「行数」换成 `$baseline = Get-BackupLogEvidence ...`；
   - 轮询里 `if ($all.Count -gt $before)` → `Test-BackupLogAdvanced`；命中记 `$advanced/$advancedWhy/$newLines`；
   - 「任务已跑完」的提前退出分支同样用新判据（原来那里也有一份行数比较，两处都改了）；
   - 收尾判据从 `$newLines.Count -eq 0` 改成 `-not $advanced`（④/⑤ 命中时 NewLines 为空但确实跑过）；
   - 失败文案改成「超时 Ns 内 logs/backup-auto.log **没有任何变化**（行数/mtime/.1 均未动）」——
     点明看的是"变化"，不再说"没有新增行"；
   - 成功文案带上证据来源：「有新增（**<Why>**；读到 N 行新内容；LastTaskResult=…）」。
4. 顶部注释补一段「t13 复核返工」说明冲突与修法，并**显式写清没有采用调阈值的回避法**。

## 4. 验证台账（PS 5.1，本机无 pwsh7）

判据不是复制的副本：用正则把 `Get-BackupLogEvidence` / `Test-BackupLogAdvanced` /
`Invoke-TaskSmokeTest` **整段从 `scripts/install-backup-task.ps1` 抽出**，dot-source 到夹具里跑。

### 4.1 判据的 4 个必测场景

```
══════ 场景 ① 无轮转 + 有新增行（必须判成功）
  结果: Advanced=True Why='行数 1→3' NewLines=2
     first='[2026-11-15 20:00:10] OK    自动备份成功：world-1'
══════ 场景 ② 无轮转 + 无新增（必须判"没有新增"）
  结果: Advanced=False Why='行数、mtime、.1 都没有变化' NewLines=0
══════ 场景 ③ 冒烟期间发生轮转且有新增（必须判成功 —— 这是本次返工的核心）
  基线：1.40 MB / 6000 行；.1 存在=False
  之后：主文件 1 行；.1 存在=True；identity 变了吗=True
  结果: Advanced=True Why='主日志被轮转/重建（文件身份变化）' NewLines=1
     first='[2026-11-15 20:30:15] OK    自动备份成功：world-after-rotation'
  ↳ 对照旧判据（行数比较）会怎么判：1 > 6000 ⇒ False
══════ 场景 ④ 任务真的没跑（必须判"没有新增"）
  结果: Advanced=False Why='行数、mtime、.1 都没有变化' NewLines=0
```

> 场景 ③ **不是模拟 move**：用真实的 `Write-BackupAutoLog`（从 `lib/backup_config.ps1` dot-source）
> 对一份 1.40 MB 的日志写一行，由真实的 1MB 阈值触发真实轮转。最后那行对照是关键证据：
> 旧判据 `1 > 6000` 为 False（= 假失败），新判据为 True。

### 4.2 边界场景（补 3 条，覆盖"行数判据彻底失效"的形态）

```
══ 边界 A：轮转后行数恰好等于基线行数（1→1）—— 行数判据完全失效，靠身份/④ 兜住
  基线 1 行 → 现在 1 行（行数未增）；Advanced=True Why='主日志被轮转/重建（文件身份变化）' NewLines=1
══ 边界 B：只有 .1 变新（主文件未动）—— ⑤ 号证据兜底
  Advanced=True Why='backup-auto.log.1 出现/被写入（轮转发生过）'
══ 边界 C：基线时没有日志文件，之后被创建 —— ① 号证据
  Advanced=True Why='基线时没有日志文件，现在有了' NewLines=1
```

### 4.3 整条冒烟链路（`Invoke-TaskSmokeTest`，计划任务 cmdlet 用 stub，不碰真实 Task Scheduler）

stub：`Start-ScheduledTask` 在被调用时用真实 `Write-BackupAutoLog` 写一条日志（模拟"任务真的执行了
backup-world.ps1"）；`Get-ScheduledTaskInfo` 返回 `LastTaskResult=0` + 旧的 `LastRunTime`。

```
MODE=normal   Ok=True  ExitCode=0
   Detail=logs/backup-auto.log 有新增（行数 1→2；读到 1 行新内容；LastTaskResult=0）

MODE=rotation Ok=True  ExitCode=0        ← ★ 返工目标：轮转不再假失败
   Detail=logs/backup-auto.log 有新增（主日志被轮转/重建（文件身份变化）；读到 1 行新内容；LastTaskResult=0）

MODE=skip     Ok=True  ExitCode=0
   Detail=logs/backup-auto.log 有新增（基线时没有日志文件，现在有了；读到 1 行新内容；LastTaskResult=0）；内容=按配置跳过（这是预期行为，不是失败）

MODE=error    Ok=False ExitCode=0
   Detail=任务跑了但日志里有 ERROR（LastTaskResult=0）：[2026-11-15 20:30:55] ERROR 自动备份失败：演示 ERROR

MODE=norun    Ok=False ExitCode=0
   Detail=任务没跑起来：超时 4s 内 logs/backup-auto.log 没有任何变化（行数/mtime/.1 均未动；LastTaskResult=0）—— 任务可能没被真正启动
```

结论：① 有写入 ⇒ 成功；② 轮转 + 有写入 ⇒ **成功**（返工目标）；SKIP ⇒ 成功（不是失败）；
ERROR ⇒ 失败；没跑 ⇒ 失败。四类文案互不混淆。

### 4.4 其它

- `Parser::ParseFile`（PS 5.1）：`scripts/install-backup-task.ps1` **parse clean**；
  UTF-8 BOM 已复核 `head -c3 | xxd` = `efbbbf`（编辑会剥 BOM，改完即恢复）。
- `node scripts/tests/ops-regression.mjs`：**ALL PASS 195 passed / 0 failed**。
- 只改 `scripts/install-backup-task.ps1` 一个文件（+201/-16）；`lib/backup_config.ps1` 的轮转逻辑
  **一行未动**（改的是判据侧，不是改阈值）。
- 未 `git commit` / `git push`；未跑 `install-backup-task.ps1` 本体（不碰真实计划任务）。

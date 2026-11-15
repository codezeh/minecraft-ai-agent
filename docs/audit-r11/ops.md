# 第十一轮审计 · 运维脚本与部署（ops）

审计对象：`scripts/*.ps1`、`scripts/lib/*`、`scripts/tests/*`、`scripts/*.mjs`、`mindcraft/docker-compose.yml`、`config/*.json`、`.gitattributes`、`.gitignore`、`*.bat`
审计方式：**只读**静态审计。全程未执行 provision / release / backup / install-task / deny-rcon 等任何会改变系统状态的脚本。所有 `file:line` 均已逐一打开该行核对。
产出：本文。共 20 条（高 1 / 中 9 / 低 10），另附「已核对且通过」清单（避免下轮重复劳动）。

---

## 0. 结论速览

| ID | 严重度 | 一句话 | 位置 |
|---|---|---|---|
| OPS-01 | 高 | compose 烟测直接用**生产存档目录与生产任务板库**，写坏了才在事后比对发现 | `scripts/compose-smoke.ps1:96` / `mindcraft/docker-compose.yml:32,34` |
| OPS-02 | 中 | viaproxy 镜像用 `:latest`，版本不可复现 | `mindcraft/docker-compose.yml:49` |
| OPS-03 | 中 | viaproxy 以 root 运行、无资源/日志/只读约束，宿主目录 rw 挂入 | `mindcraft/docker-compose.yml:48-59` |
| OPS-04 | 中 | 两个服务都没有 `restart:` 与日志上限 ⇒ 崩溃不自愈、日志涨满磁盘 | `mindcraft/docker-compose.yml:1-46` |
| OPS-05 | 中 | `keep=0` 语义反转：配置说「保留 0 份」，代码实际「永不清理」 | `scripts/lib/backup_config.ps1:78` / `scripts/backup-world.ps1:1077` |
| OPS-06 | 中 | 备份清理失败被 `SilentlyContinue` 吞掉，且无剩余空间预检 | `scripts/backup-world.ps1:1082-1085` |
| OPS-07 | 中 | ACL 加固的回滚指引不成立；且新生成的 token 会继承目录 ACE | `scripts/harden-credentials-acl.ps1:24,162,270` |
| OPS-08 | 中 | 启动门禁只认 ACL 体检的 `exit 3`，其它失败码静默放过 | `scripts/start-panel.ps1:323-327` |
| OPS-09 | 中 | ACL 自检把「合法空文件」判成「把自己锁在外面」⇒ 误报 exit 5 | `scripts/harden-credentials-acl.ps1:250-251` |
| OPS-10 | 中 | 计划任务冒烟有竞态，可能把「注册并运行成功」报成 FAIL | `scripts/install-backup-task.ps1:68-80` |
| OPS-11 | 中 | server.jar 落盘非原子（跨卷 Move-Item / Copy-Item -Force 覆盖） | `scripts/provision.ps1:415,438` |
| OPS-12 | 中 | 发布自检把控制台 token 明文写进 `%TEMP%\.env`，被强杀即残留 | `scripts/release.ps1:672-678,769` |
| OPS-13 | 低 | 烟测把可执行 `.mjs` 写进 `%TEMP%` 再执行，无清理兜底 | `scripts/compose-smoke.ps1:403,425,632` |
| OPS-14 | 低 | 演练退出码只看失败数，不看「断言条数=15」的 verdict，两者会分叉 | `scripts/restore-drill.ps1:251,769` |
| OPS-15 | 低 | 计划任务 principal 用 `%USERDOMAIN%\%USERNAME%`，域/微软账户下易失败 | `scripts/install-backup-task.ps1:142` |
| OPS-16 | 低 | `compat.lock.json` 为非原子写入，中断可得半截锁文件 | `scripts/compat-lock.mjs:416` |
| OPS-17 | 低 | `logs/backup-auto.log` 只追加、无轮转/上限 | `scripts/lib/backup_config.ps1:118-120` |
| OPS-18 | 低 | `config/backup.json.bak-20261109123232` 是未忽略的手工残留 | `config/`（未 tracked） |
| OPS-19 | 低 | 面板脚本 `$ErrorActionPreference='Continue'` + `Read-Host` 阻塞 | `scripts/stop-panel.ps1:6,20,50,139` |
| OPS-20 | 低 | 容器以 uid 1000 写宿主 bind mount，原生 Linux 宿主上会写不进去 | `mindcraft/docker-compose.yml:28-34` + `Dockerfile:118` |

---

## 1. 高

### OPS-01 烟测直接对**生产**存档目录与任务板库做读写，属于「事后发现」而非「事前隔离」

- **位置**：`scripts/compose-smoke.ps1:96`（`$ComposeFile = Join-Path $MindDir 'docker-compose.yml'`）、`:332`（project 名随机）、`:587-609`（restart 前后比对 world_id / 板计数）；配合 `mindcraft/docker-compose.yml:34`（`- ../server/world:/app/world`）与 `:32`（`- ./bots:/app/bots`）
- **证据摘录**：
  - `scripts/compose-smoke.ps1:96`
    ```powershell
    $ComposeFile = Join-Path $MindDir 'docker-compose.yml'
    ```
  - `mindcraft/docker-compose.yml:32-34`
    ```yaml
      - ./bots:/app/bots
      # 必须挂：否则 sidecar 落在容器可写层，重建容器 = 新 world_id（数据看起来被清空）。
      - ../server/world:/app/world
    ```
  - `scripts/compose-smoke.ps1:587`（发现写入后只是把本次判成失败）
    ```powershell
    Stop-Smoke ('world_id 文件内容变了（sha256 ... → ...）') 'sidecar 不该被重写；确认没有别的进程（另一份面板/容器）在争抢同一存档目录。'
    ```
- **失败场景**：机器上 docker 可用 → 跑 `scripts\compose-smoke.ps1`（脚本本身不要求先停面板、也不复制存档）→ compose 用**真实** compose 文件，`../server/world` 与 `./bots` 是线上唯一一份存档/任务板 → 容器内的 mindserver 对这两个目录有**写权限**。此时若：
  - 线上服务端或面板没停（脚本没有「服务端在跑就拒绝」的前置门禁，只看 8080 端口是否被占），或
  - 存档目录里恰好缺 `world-id.json`（新机/刚恢复），
  容器就会**写入/新建** sidecar 与 `board.sqlite`。
- **后果**：`world_id` 一变，面板上「板与队伍」看起来被清空（这正是 `docker-compose.yml:23-25` 自己写下的坑）；若容器与线上进程并发写 `board.sqlite`，还可能拿到 SQLite 损坏，且损坏是**静默**的（要等下一次读板才炸）。脚本的 sha256 比对能**事后**报警，但不能阻止写入，也不能区分「容器写的」与「线上自己写的」。
- **修复建议**：
  1. 烟测改为使用**派生 compose 覆盖文件**（`docker-compose.smoke.yml`）把两个 bind mount 换成 `tmp/smoke-<id>/world` 与 `tmp/smoke-<id>/bots`（`docker compose -f docker-compose.yml -f docker-compose.smoke.yml`），生产路径只读不挂。
  2. 至少在启动前加硬门禁：`Get-OwnServerJava`/面板进程在跑 ⇒ 直接 `Stop-Smoke`；`../server/world` 以只读方式挂（`:ro`）做「挂载源存在性」验证。
  3. 「重启前后 world_id 不变」这条断言在副本上跑同样成立，断言强度不下降。
- **验证方式**：改后跑 `scripts\compose-smoke.ps1`，同时用 `Get-FileHash` 记录 `server/world/world-id.json` 与 `mindcraft/bots/**/board.sqlite` 的 mtime+sha256，前后必须逐字节一致；再故意删掉副本目录里的 `world-id.json`，确认生成落在 `tmp/smoke-*` 而不是 `server/world`。

---

## 2. 中

### OPS-02 镜像 tag 漂移：viaproxy 用 `:latest`

- **位置**：`mindcraft/docker-compose.yml:49`
- **证据摘录**：
  ```yaml
  viaproxy: #use this service to connect to an unsupported minecraft server versions. ...
    image: ghcr.io/viaversion/viaproxy:latest
  ```
- **失败场景**：上游推新 tag 后，同一份 compose 在两台机器/两个时间点 `pull` 到不同镜像；viaproxy 是 Java 代理，升级常伴随协议与配置格式变化。
- **后果**：`docker compose up` 结果不可复现；出问题时无法回答「昨天那版是哪个 commit」。与仓库其它地方（`Dockerfile` 用 `node:22-bookworm-slim` + `npm ci`、`compat.lock.json` 固定双仓 commit）的可复现口径不一致。
- **修复建议**：钉到具体版本 tag（`ghcr.io/viaversion/viaproxy:2.2.x`），最好的形式是 `image: …@sha256:<digest>`；把「为何钉这个版本」写进注释，升级走一次显式改动。
- **验证方式**：`docker compose -f mindcraft/docker-compose.yml config` 的输出里 viaproxy 段不得含 `latest`；`docker image inspect` 记录 digest 并与注释一致。

### OPS-03 viaproxy 服务无最小权限约束

- **位置**：`mindcraft/docker-compose.yml:48-59`（尤其 `:49-51`）
- **证据摘录**：
  ```yaml
  viaproxy:
    image: ghcr.io/viaversion/viaproxy:latest
    volumes:
      - ./services/viaproxy:/app/run
  ```
- **失败场景**：该镜像默认以 root 运行，`/app/run` 是宿主可写目录；容器内进程被上游代理协议打穿（viaproxy 解析的是**陌生服务器**发来的握手与数据包）即等于宿主上以 root 写 `./services/viaproxy`。同时缺 `restart:`、`mem_limit`/`cpus`、`read_only`、`cap_drop`。
- **后果**：一个「为了方便连不支持的版本」的可选服务，成为整份 compose 里权限最大、最不受约束的一环；且它 `profiles: [viaproxy]` 才启动，平时没人看，风险长期潜伏。
- **修复建议**：加 `user: "1000:1000"`（或镜像内非 root 用户）、`read_only: true` + 只把 `/app/run` 作为可写卷、`cap_drop: [ALL]`、`security_opt: [no-new-privileges:true]`、`mem_limit`/`cpus`、`restart: unless-stopped`。
- **验证方式**：`docker compose --profile viaproxy up -d` 后 `docker inspect --format '{{.Config.User}} {{.HostConfig.ReadonlyRootfs}}' <容器>`，期望非空用户 + `true`；`docker exec <容器> id` 不应是 uid 0。

### OPS-04 两个服务都没有 restart 策略与日志上限

- **位置**：`mindcraft/docker-compose.yml:1-46`（`mindcraft` 服务整段无 `restart:` / `logging:`），`:48-59` 同
- **证据摘录**：全文 59 行中不存在 `restart:`、`logging:`、`deploy.resources`、compose 级 `healthcheck`（`healthcheck` 只在 `Dockerfile:120` 定义，compose 未用它做依赖判据）
- **失败场景**：mindserver 因缺 token/挂载错而退出 → 容器停在那里不重启，用户看到「面板打不开」但没人知道为什么；另一侧，`json-file` 驱动默认**无上限**，长期运行的容器日志（mindserver 输出很啰嗦）把宿主磁盘写满。
- **后果**：① 自愈能力为零，需要人工 `up`；② 磁盘写满会连带打挂备份（`backup-world.ps1` 写不进去）、SQLite（写板失败）与 Minecraft 存档（chunk 写失败可能损坏区块）—— 一次「日志涨满」可以升级成「存档事故」。
- **修复建议**：
  ```yaml
  restart: unless-stopped
  logging:
    driver: json-file
    options: { max-size: "10m", max-file: "3" }
  ```
- **验证方式**：`docker compose config` 中能看到 `restart`/`logging`；跑 24h 后 `docker inspect --format '{{.HostConfig.LogConfig}}'` 与容器日志目录 `du -sh`，确认封顶。

### OPS-05 `keep=0` 语义反转：配置允许 0，代码把它当成「不清理」

- **位置**：`scripts/lib/backup_config.ps1:78`（校验允许 0）、`scripts/backup-world.ps1:1077`（`if ($Keep -gt 0)`）
- **证据摘录**：
  ```powershell
  # scripts/lib/backup_config.ps1:78
  if ([int]::TryParse([string]$raw.keep, [ref]$k) -and $k -ge 0 -and $k -le 365) { $cfg.keep = $k }
  ```
  ```powershell
  # scripts/backup-world.ps1:1077
  # ── 保留策略（只清理本脚本产出的目录：必须含 manifest.json）──────────
  if ($Keep -gt 0) {
  ```
- **失败场景**：用户想「只留最新 1 份、旧的都删」→ 把 `keep` 写成 `0`（在很多工具里 0 = 不保留）→ 校验通过（`0` 合法）→ 保留策略**整段被跳过** → 每次备份都留着，`backups/` 只增不减。
- **后果**：磁盘被备份涨满；而备份与存档同盘，涨满后最先受害的是 Minecraft 存档写入。更糟的是「用户以为自己配置对了」，`config/backup.json` 里写着 `"keep": 0` 会被当成有效证据。
- **修复建议**：二选一，且必须在**读取侧**就明确：
  1. 校验范围改成 `1-365`（把 0 判为非法并记 warning，明确说「0 不代表不保留」）；
  2. 或保留 `0` 但语义定为「备份后立即清理全部旧备份、只留本次」，把 `if ($Keep -gt 0)` 改成 `if ($Keep -ge 0)`，实现时**必须显式排除刚建好的那份**（`$final`），否则会把自己刚做的备份删掉。
- **验证方式**：把 `config/backup.json` 设成 `"keep": 0` 后跑一次 `backup-world.ps1 -FromConfig`，检查 `backups/` 的目录数；再设 `"keep": 1` 验证只剩最新一份且**本次新建的那份还在**。

### OPS-06 备份保留策略的删除失败被静默，且无剩余空间预检

- **位置**：`scripts/backup-world.ps1:1082-1085`
- **证据摘录**：
  ```powershell
  foreach ($d in $olds) {
      Write-Info "清理旧备份：$($d.Name)"
      Remove-Item $d.FullName -Recurse -Force -ErrorAction SilentlyContinue
  }
  ```
- **失败场景**：旧备份里有被占用/只读/长路径/AV 锁定的文件 → `Remove-Item` 失败但被 `SilentlyContinue` 吞掉 → 日志仍打印「清理旧备份：world-2026…」并 `exit 0`。
- **后果**：保留策略「看起来生效了」但实际没删，`backups/` 持续增长直到磁盘满；用户唯一的判据是屏幕上那行「清理旧备份」，而它是错的。这是本仓一贯要防的「静默失败」，这里还留着。
- **修复建议**：
  1. 删除后**回读校验**：`if (Test-Path -LiteralPath $d.FullName) { 记 WARN/ERROR 到 backup-auto.log，并计入失败 }`。
  2. 备份开始前做一次剩余空间预检（`Get-PSDrive` 或 `[IO.DriveInfo]`），低于「上次备份体积 × 1.5」就 WARN/拒绝。
  3. 删除循环里去掉 `-ErrorAction SilentlyContinue`，改为逐条 `try/catch` 记录到日志。
- **验证方式**：手工把某个 `world-*` 下的文件设为只读/加锁，跑一次备份，确认日志出现明确的「清理失败」并且退出码非 0（或至少 WARN 且被后续校验脚本报出来）。

### OPS-07 ACL 加固的回滚指引不成立；新生成的 token 会继承目录 ACE

- **位置**：`scripts/harden-credentials-acl.ps1:24`、`:162`、`:270`
- **证据摘录**：
  ```powershell
  # :24 回滚（任意一项）：
  #   icacls <文件> /inheritance:e          # 恢复继承
  ```
  ```powershell
  # :158-164 目录写守卫：白名单三条 FullControl + 「其他已认证账户只读」
  $grants = @(
      ($who + ":(OI)(CI)F"),
      "NT AUTHORITY\SYSTEM:(OI)(CI)F",
      "BUILTIN\Administrators:(OI)(CI)F",
      "NT AUTHORITY\Authenticated Users:(OI)(CI)RX"
  )
  ```
- **失败场景 A（回滚不成立）**：`Set-HardenedAcl` 先把继承断开并**清空**显式规则再写回三条（`:99-127`），`Set-DirWriteGuard` 用 `icacls /inheritance:r` + `/grant:r`（`:150-165`）。用户按 `:24` 的指引执行 `icacls <文件> /inheritance:e` 时：继承的 ACE 回来了，但**脚本写下的显式 ACE 仍然留在 DACL 里** ⇒ 结果是「继承 + 显式」的**并集**，权限比加固前更宽，而不是「回到加固前」。
- **失败场景 B（加固会自己失效）**：`mindcraft` 目录被授予 `Authenticated Users:(OI)(CI)RX` 且带 `OI/CI` 继承（`:162`）。而 `.mindserver-token` 是 mindserver **每次启动重写**的文件（`docker-compose.yml:14` 与 `compose-smoke.ps1:214` 都写明该文件会被删/重建）——重建出来的新文件**继承目录 ACE**，于是又变成「本机其他已认证用户可读」。加固只是**某个时间点的快照**。
- **后果**：A ⇒ 回滚动作反而放宽权限，下次体检又报「过宽」，用户在两套状态间反复；B ⇒ 控制台握手 token 在本机多用户环境下周期性可读（能抢控制台），而文档与 `config` 都说「已收口」。
- **修复建议**：
  1. 回滚指引改成真实可逆的两步：`icacls <目标> /inheritance:e` **然后** `icacls <目标> /remove:g "<当前账户>" "NT AUTHORITY\SYSTEM" "BUILTIN\Administrators"`（写守卫还要 `/remove:g "NT AUTHORITY\Authenticated Users"`），并说明顺序；或提供 `-Rollback` 开关把两件事都做掉。
  2. 对 token 这类「每次启动重建」的文件，不要只依赖手动加固：在 `start-panel.ps1` 读到 token 之后（`:550-556` 已经读该文件）顺手把该文件 DACL 收紧为「仅当前账户」，或让 mindserver 写入后设置 ACL；也可让目录的 `Authenticated Users:(OI)(CI)RX` 不再向**文件**继承，使新文件不继承读权限。
  3. 体检脚本增加一条断言：若某凭据目标的 DACL 与父目录完全一致（说明只是被继承、没被单独收口）⇒ 报「未收口」。
- **验证方式**：`icacls mindcraft\.mindserver-token` 记录当前 DACL → 重启面板生成新 token → 再 `icacls` 该文件，确认仍只有「当前账户/SYSTEM/Administrators」；另用另一非管理员账户 `type` 该文件，应拒绝访问。

### OPS-08 启动门禁只认 ACL 体检的 `exit 3`，其它失败码被静默放过

- **位置**：`scripts/start-panel.ps1:320-328`
- **证据摘录**：
  ```powershell
  $aclScript = Join-Path $PSScriptRoot 'harden-credentials-acl.ps1'
  if (Test-Path -LiteralPath $aclScript) {
      & powershell -NoProfile -ExecutionPolicy Bypass -File $aclScript | Out-Null
      if ($LASTEXITCODE -eq 3) {
          Write-Warn2 '[警告] 有凭据类文件仍是"本机所有用户可读"（体检 exit 3）。'
  ```
- **失败场景**：体检脚本的退出码语义是 `0=已收口 / 3=有过宽 ACE / 4=Apply 后仍不干净 / 5=把自己锁在外面 / 1=异常`。这里只处理 `3`，其余一律静默；而 `exit 1`（体检**根本没跑成**，例如 `Get-Acl` 抛错、目标路径不存在）恰恰是最需要人看的情况。另外 `| Out-Null` 把体检的逐条 ACL 明细也丢了。
- **后果**：ACL 处于「未知」状态时面板照常启动，用户看到正常的控制台，而「凭据已收口」这个前提根本没被验证过 —— 一个失败的检查变成了隐形的放行。
- **修复建议**：把非 0 退出码全部分类处理：`3` ⇒ 现有告警；`4`/`5` ⇒ 红字 + 修法（提示先用 `-Apply`，必要时用新的 `-Rollback`）；`1` 或其它 ⇒ 红字「ACL 体检未能完成，凭据可读性未知」并打印输出（去掉 `| Out-Null`，或失败时才回放缓存输出）。
- **验证方式**：把 `harden-credentials-acl.ps1` 临时改成 `exit 1`（在副本上做），跑 `start-panel.ps1 -DryRun`，确认出现可见告警而非静默继续；恢复后重跑确认无回归。

### OPS-09 ACL 自检把「合法空文件」判成「把自己锁在外面」

- **位置**：`scripts/harden-credentials-acl.ps1:245-266`（关键在 `:250-251`）
- **证据摘录**：
  ```powershell
  try {
      $bytes = [System.IO.File]::ReadAllBytes($t.Path)
      if ($bytes.Length -eq 0) { throw '读到了空文件' }
  ```
- **失败场景**：`$fileTargets` 里有 `'mindcraft\.env*'`、`'mindcraft\vault\*'`、`'config\*.json'`（`:47-56`）这些**通配展开**的目标。其中完全可能出现合法的 0 字节文件：占位的 `.env`、刚被创建还没写的 vault 文件、编辑器留下的空 `*.json`。加固完成后自检对它 `throw`，整轮以 `exit 5` 结束。
- **后果**：`exit 5` 的语义是「加固把应用自己锁在外面了」，调用方会据此去「恢复继承」——把刚加固好的其它文件一并放宽。空文件本身其实完全正常。这是「用一个错误的判据驱动一个危险的回滚动作」。
- **修复建议**：空文件不算失败，改成 `Write-Host '  ok  空文件（0 字节，仅验证可写）'`；真正要判的是**权限**：读失败/打开写句柄失败才是 `exit 5`。另外 `ReadAllBytes` 会把大文件整个读进内存，凭据文件不需要，改成只打开句柄即可。
- **验证方式**：在副本仓库里造一个 0 字节的 `mindcraft/.env`，跑 `harden-credentials-acl.ps1 -Apply`，期望 `exit 0` 而不是 `5`。

### OPS-10 计划任务冒烟存在竞态，可能把成功报成 FAIL

- **位置**：`scripts/install-backup-task.ps1:59-81`（关键 `:71` 与 `:78`）
- **证据摘录**：
  ```powershell
  while ((Get-Date) -lt $deadline) {
      Start-Sleep -Seconds 3
      $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
      if ($info -and $info.LastTaskResult -ne 267009) { break }
  }
  ...
  $ok = ($code -eq 0 -or $code -eq 267009) -and $grew
  ```
- **失败场景**：`Start-ScheduledTask` 之后第 3 秒轮询。如果任务此刻**还没真正开始跑**（Task Scheduler 排队，或上一次的 `0` 仍挂在 `LastTaskResult` 上），`-ne 267009` 立刻成立 → 循环提前 `break` → 此时 `logs/backup-auto.log` 尚未新增行 → `$grew = $false` → `Ok = $false` → 脚本打印 `FAIL 冒烟执行未通过` 并 `exit 1`，尽管任务已注册成功且几秒后确实跑通了。
- **后果**：① 用户看到「安装失败」，会去重复注册/卸载，或误以为自动备份没配好（其实它是好的）；② 该 `exit 1` 若被 CI/安装流程当真，会把健康环境判成坏环境（假阴性比假阳性更耗人）。
- **修复建议**：以「日志增长」为主判据、`LastTaskResult` 为辅：循环条件改为「`$grew` 为真」或超时；开始前先记 `LastRunTime`，只认本次之后的结果；并把文案区分为「任务没跑起来（超时且日志无新增）」与「跑了但 `LastTaskResult != 0`」。
- **验证方式**：连续 5 次 `install-backup-task.ps1`（每次先 `-Uninstall`），5 次都应打印冒烟通过；再人为把 `dailyAt` 改成近期时刻，验证日志确实新增。

### OPS-11 server.jar 落盘非原子，跨卷移动/覆盖中断可得半截 jar

- **位置**：`scripts/provision.ps1:438`（下载路径）、`:415`（本地拷贝路径）
- **证据摘录**：
  ```powershell
  # :428  $tmp = Join-Path $env:TEMP ('provision-paper-' + ... )
  # :438
  Move-Item -LiteralPath $tmp -Destination $jarTarget -Force
  ...
  # :415
  Copy-Item -LiteralPath $JarFile -Destination $jarTarget -Force
  ```
- **失败场景**：`$tmp` 在 `%TEMP%`（通常在 `C:`），`$jarTarget` 在仓库盘（本例 `E:`）。`Move-Item` 跨卷是「先复制、后删源」，**不是**原子重命名。复制到一半（Ctrl-C、断电、磁盘满、AV 扫描）⇒ `server/server.jar` 是**截断文件**，而原来的好 jar 已被 `-Force` 覆盖。`:415` 的 `Copy-Item -Force` 同理：直接覆盖目标，中断即半截。
- **后果**：下一次起服 java 报 `Invalid or corrupt jarfile`；更坏的是中途**没有 sha256 复验**（`:405`/`:433` 只校验源/临时文件），所以「半截 jar」在磁盘上没有任何标记能被后续检查发现。离线环境下恢复成本等于停摆。
- **修复建议**：改成同目录原子落盘：下载/复制到 `server\.server.jar.new`（与目标**同一卷**）→ 复验 sha256（复用已算出的 `$expectSha`）→ `Move-Item -LiteralPath 'server\.server.jar.new' -Destination $jarTarget -Force`（同卷即原子 rename）。`.gitignore` 补 `server/*.jar.new`。
- **验证方式**：下载过程中 `Ctrl-C`，确认 `server/server.jar` 要么是**旧的完整文件**、要么不存在，绝不出现半截；`java -jar server/server.jar --version`（或 `jar tf`）能正常打开。

### OPS-12 发布自检把控制台 token 明文写进 `%TEMP%` 的 `.env`，被强杀即残留

- **位置**：`scripts/release.ps1:672-678`（写）、`:769`（清）
- **证据摘录**：
  ```powershell
  $envFileWin = Join-Path ([System.IO.Path]::GetTempPath()) ('t10-env-' + [guid]::NewGuid().ToString('N') + '.env')
  $envLines = @(
      "MINDSERVER_TOKEN=$token",
  ...
  Set-Content -LiteralPath $envFileWin -Value $envLines -Encoding ASCII
  ```
  ```powershell
  # :769 只有在 finally 里才删
  if (Test-Path -LiteralPath $envFileWin) { Remove-Item -LiteralPath $envFileWin -Force -ErrorAction SilentlyContinue }
  ```
- **失败场景**：`finally` 覆盖不到的情形：进程被 `Stop-Process -Force`、任务管理器结束、断电、宿主崩溃。文件里是**明文** `MINDSERVER_TOKEN`，文件名带 GUID 但无 ACL 收紧，且会一直躺在 `%TEMP%`。
- **后果**：一个能拿控制台的握手令牌长期留在临时目录。虽然 `%TEMP%` 在正常 Windows 上是「仅本用户可读」，但：① 任何以该用户身份运行的进程都能读到；② 备份/取证/同步工具会把 `%TEMP%` 一起打包；③ 令牌同时在 `--env-file`（`docker inspect` 可见）与 `docker run` 命令行出现过，清理点分散。属于「凭据留存窗口」被无意拉长。
- **修复建议**：① 创建后立刻用 `SetAccessRuleProtection`/`icacls /inheritance:r /grant:r` 收紧到仅当前账户；② 脚本启动时顺手清理超过 1 小时的 `t10-env-*.env`/`t10-body-*.html` 残留；③ 更彻底的是只把 `SETTINGS_JSON` 留在 env-file、`MINDSERVER_TOKEN` 走 `-e MINDSERVER_TOKEN=…` 不落盘（注释里给的理由是 `SETTINGS_JSON` 的引号问题，与 token 无关）。
- **验证方式**：正常跑完一轮后 `Get-ChildItem $env:TEMP -Filter 't10-env-*.env'` 应为空；中途 `Stop-Process -Force` 后再看该文件是否存在、`icacls` 的 DACL 是否只含当前账户。

---

## 3. 低

### OPS-13 烟测把可执行 `.mjs` 写进 `%TEMP%` 再 `node` 执行，无失败兜底

- **位置**：`scripts/compose-smoke.ps1:403`、`:425`、`:632`
- **证据摘录**：
  ```powershell
  $script:BoardHelper = Join-Path ([System.IO.Path]::GetTempPath()) ('mc-board-count-' + [guid]::NewGuid().ToString('N') + '.mjs')
  ...
  Set-Content -LiteralPath $script:BoardHelper -Value $boardHelperSrc -Encoding UTF8
  ```
  ```powershell
  if (Test-Path -LiteralPath $script:BoardHelper) { Remove-Item -LiteralPath $script:BoardHelper -Force -ErrorAction SilentlyContinue }
  ```
- **失败场景**：「写文件 → 执行它」两步之间无完整性校验；若 `Set-Content` 部分失败/磁盘满，`node` 会执行一个截断脚本；进程被强杀时 `:632` 的清理不会跑，`.mjs` 留在 `%TEMP%`。
- **后果**：风险有限（`%TEMP%` 在 Windows 上按用户隔离，其他账户写不进来），但这是「把可执行内容写到磁盘再跑」的模式，与仓库自身 `.dockerignore:37-49`（`*.token`、`credentials*.json` 一律不出本机）的谨慎程度不匹配；截断执行还会给出误导性的烟测失败。
- **修复建议**：改为 `node --input-type=module -e <src>`（与 `Dockerfile:109` 校验 web-dist 的做法一致，完全不落盘）；若必须落盘，写入后校验 `(Get-Item …).Length` 与源串长度，并在脚本启动时清理遗留。
- **验证方式**：改成 `-e` 后确认 `$env:TEMP` 下不再出现 `mc-board-count-*.mjs`，且烟测结论与改前一致。

### OPS-14 演练退出码只看失败数，不看「断言条数 = 15」的 verdict

- **位置**：`scripts/restore-drill.ps1:251`（verdict 判据）与 `:769`（退出码判据）
- **证据摘录**：
  ```powershell
  # :251
  verdict     = $(if ($failed -eq 0 -and $script:results.Count -eq $script:expectedAssertions) { 'PASS' } else { 'FAIL' })
  ```
  ```powershell
  # :768-769
  $exitCode = 0
  if ($rep.fail -gt 0) { $exitCode = 1 }
  ```
- **失败场景**：报告把「只跑了 14 条断言、全 PASS」判为 `verdict=FAIL`（谨慎是对的），但进程仍 `exit 0`。将来若新增/条件跳过断言，就会出现 `verdict=FAIL` + `exit 0`。
- **后果**：`report.json` 说 FAIL、CI 看到 exit 0 当成功 —— 「证据文件」与「退出码」互相矛盾，事后无法判断该信哪个。目前 15 个 id 每条分支都会落一条（`:340-765`），所以是**潜在**缺陷而非现行。
- **修复建议**：退出码直接由 `$rep.verdict` 决定（`if ($rep.verdict -ne 'PASS') { $exitCode = 1 }`），单一判据；并在报告里显式写「期望 15 条 / 实际 N 条」。
- **验证方式**：在副本里删掉一条 `Add-Result` 调用，跑演练，确认 `verdict=FAIL` 且 `$LASTEXITCODE=1`。

### OPS-15 计划任务 principal 用 `%USERDOMAIN%\%USERNAME%`，部分账户形态下注册必失败

- **位置**：`scripts/install-backup-task.ps1:142`
- **证据摘录**：
  ```powershell
  $principal = New-ScheduledTaskPrincipal -UserId ("{0}\{1}" -f $env:USERDOMAIN, $env:USERNAME) -LogonType $LogonType -RunLevel Limited
  ```
- **失败场景**：微软账户登录（`USERDOMAIN` 可能为 `MicrosoftAccount`）、Entra/Azure AD 加入的设备、或 `USERDOMAIN` 与本地 SAM 不一致时，该 `UserId` 不是可解析账户名。
- **后果**：`Register-ScheduledTask` 抛出的错误文本与真实原因无关，用户被引导去「以管理员身份运行」（`:162-163`），而管理员也没用 —— 排障方向被带偏。
- **修复建议**：改用 `[System.Security.Principal.WindowsIdentity]::GetCurrent().Name`（本仓 `harden-credentials-acl.ps1:43` 已这么做），它总能给出可解析的身份；失败时把算出的 `UserId` 打印出来。
- **验证方式**：在本地账户与域/微软账户下各跑一次 `-WhatIf`，确认打印的 `UserId` 与 `whoami` 一致；再实际注册确认成功。

### OPS-16 `compat.lock.json` 非原子写入

- **位置**：`scripts/compat-lock.mjs:416`
- **证据摘录**：
  ```js
  fs.writeFileSync(LOCK_PATH, JSON.stringify(lock, null, 2) + '\n', 'utf8')
  ```
- **失败场景**：`--stamp` 中途被中断（Ctrl-C、磁盘满），`compat.lock.json` 变成半截 JSON。它是 **git 跟踪**的发布门禁输入。
- **后果**：`--verify` 会报「解析失败」而不是「锁与仓库不一致」，两种结论的处置完全不同；半截文件也容易被 `git add` 进提交。
- **修复建议**：写 `LOCK_PATH + '.tmp'` 后 `fs.renameSync`（同目录、原子）。
- **验证方式**：`--stamp` 后对 `compat.lock.json` 做 `JSON.parse` 冒烟；在写入前人为中断，确认不产生半截文件。

### OPS-17 `logs/backup-auto.log` 无轮转与上限

- **位置**：`scripts/lib/backup_config.ps1:118-120`
- **证据摘录**：
  ```powershell
  $line = ('[{0}] {1,-5} {2}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $Level, $Message)
  Add-Content -LiteralPath $path -Value $line -Encoding UTF8
  ```
- **失败场景**：每日计划任务 + 每次停服都追加；`Get-ConsecutiveSkipCount`（`:128-138`）还要 `-Tail 50` 读它。文件只增不减。
- **后果**：增长慢（每天几行），但没有上限就是「永久」；而它是「到底备没备」的唯一证据源，被撑大后全量读取（`install-backup-task.ps1:63,74` 用 `.Count`）会逐渐变慢。
- **修复建议**：写入前判 `(Get-Item $path).Length -gt 1MB` ⇒ 轮转成 `backup-auto.log.1`（保留 1 份）；或每次成功备份后截断到最近 500 行。
- **验证方式**：造一个 1.1MB 的 `backup-auto.log`，跑一次停服备份，确认产生 `.1`、主文件变小且历史未丢。

### OPS-18 `config/backup.json.bak-20261109123232` 是未忽略的手工残留

- **位置**：`config/backup.json.bak-20261109123232`（`git ls-files config/` 只列出 `backup.json` / `network.json` / `worldguard-regions.yml`，故它是**未跟踪**文件）
- **证据摘录**：`ls -la config/` 含 `backup.json.bak-20261109123232  963 bytes  Nov  8 22:31`；`.gitignore` 无任何 `*.bak-*` 规则
- **失败场景**：有人 `git add -A` / `git add config/` 时把这份带时间戳的旧配置一起提交；日后排障时两份 `backup.json` 并存，不知道该信哪份。
- **后果**：配置真相出现第二个副本 —— 本仓反复强调「唯一真相（single owner）」，这是同一类问题的文件系统版；`*.bak-<时间戳>` 的命名意味着以后会不断出现新的。
- **修复建议**：`.gitignore` 增加 `*.bak-*` / `config/*.bak*`；把该文件移出 `config/`（或直接删掉，`backup.json` 才是权威）。若确有保留价值，改成 `config/backup.json.example` 之类语义明确的文件名。
- **验证方式**：`git status --porcelain --ignored config/` 中该文件应显示为 `!!`；`git check-ignore -v config/backup.json.bak-20261109123232` 有命中行。

### OPS-19 面板脚本 `$ErrorActionPreference='Continue'`，且交互式 `Read-Host` 无 DryRun 保护

- **位置**：`scripts/stop-panel.ps1:6`、`:20`、`:50`、`:139`
- **证据摘录**：
  ```powershell
  # :6
  $ErrorActionPreference = 'Continue'
  ...
  # :20
  if (-not (Test-Path -LiteralPath $procLib)) { Write-Host "[错误] 缺少进程判据库：$procLib" -ForegroundColor Red; Read-Host; exit 1 }
  ...
  # :139
  Read-Host '按回车关闭' | Out-Null
  ```
- **失败场景**：
  - `Continue` 意味着 `scripts/lib/*.ps1`（**全部不设** EAP，依赖调用方）里任何非终止错误都被吞掉继续执行。当前 `lib/rcon.ps1` 把错误包成 `@{ok=$false}` 返回、`lib/server_proc.ps1` 用 `-ErrorAction SilentlyContinue` 取进程表，因此**现在**没有实证的静默错误；但这一层没有防线，任何新加进 lib 的一行 `Get-Item $x` 失败都会被静默。
  - `:139` 的 `Read-Host` 在非交互环境（计划任务、CI、把 `.bat` 挂到别的调度器）会**永久阻塞**，让「停止面板」挂死在一个没人看的窗口上。`:20`/`:50` 的 `Read-Host` 同样没有 `-DryRun` 保护（`:44` 已经加了，另两处口径不一）。
- **后果**：① 卡死比报错难查得多；② 未来 lib 的静默失败会以「停止面板说完成了、其实没停」的形式出现 —— 这正是 `OPS-002` 当年修的那个洞的复发通道。
- **修复建议**：① `$ErrorActionPreference` 改 `'Stop'`，对确需容错的点显式 `-ErrorAction SilentlyContinue`（本仓其它脚本都是这个口径，`stop-panel` 是例外）；② 每个 `Read-Host` 统一包一层 `if (-not $DryRun -and [Environment]::UserInteractive) { … }`，或抽一个 `Wait-EnterIfInteractive`。
- **验证方式**：在无控制台会话里跑 `powershell -NoProfile -File scripts\stop-panel.ps1`（重定向 stdin），确认不阻塞且退出码正确；再故意让 lib 抛一个非终止错误，确认 `Stop` 生效。

### OPS-20 容器以 uid 1000 写宿主 bind mount，原生 Linux 宿主上会写不进去

- **位置**：`mindcraft/docker-compose.yml:28-34`（rw bind mount） + `mindcraft/Dockerfile:118-119`（`chown -R node:node /app` / `USER node`）
- **证据摘录**：
  ```yaml
      volumes:
        - ./bots:/app/bots
        - ../server/world:/app/world
  ```
  ```dockerfile
  RUN chown -R node:node /app
  USER node
  ```
- **失败场景**：Docker Desktop（Windows/macOS）上 bind mount 走 9p/virtiofs，属主被映射，能写。但**原生 Linux** 宿主上，`./bots`、`../server/world` 若是别的 uid（或 root）创建且 0755，容器内 `node`(1000) 无法写 ⇒ `world-id.json` 写不出、`board.sqlite` 打不开。
- **后果**：症状与 `docker-compose.yml:22-25` 自己描述的那个坑（`world_id` 每次重建都换 ⇒ 看起来数据被清空）**完全一样**，但原因是权限而非挂载缺失，排障会被引向错误方向。`docker-preflight.ps1:39-49` 只校验路径存在，不校验可写。
- **修复建议**：① `docker-preflight.ps1` 增加可写性探测（在目标目录创建并删除一个临时文件，失败则提示 `chown -R 1000:1000 server/world mindcraft/bots` 或给 compose 加 `user: "${HOST_UID:-1000}:${HOST_GID:-1000}"`）；② 文档把 `user:` 覆盖列为 Linux 部署的必要一步。
- **验证方式**：Linux 宿主上 `docker compose up` 后 `docker compose exec mindcraft id` 与 `ls -ln server/world` 对照 uid；`docker compose exec mindcraft sh -c 'touch /app/world/.wtest && rm /app/world/.wtest'` 必须成功。

---

## 4. 已核对且通过（本轮确认无问题，避免下轮重复劳动）

下面这些是本次**逐一核对过、确认当前实现正确**的高危点，附证据位置。

| 类别 | 核对结论 | 证据位置 |
|---|---|---|
| `robocopy /MIR` | **全仓无使用**（`grep` 0 命中），不存在「镜像删除误伤」路径 | — |
| 破坏性删除的目标校验 | 全部 44 处 `Remove-Item` 均为 `-LiteralPath` 或已锚定的 `Join-Path` 派生路径；**没有**「变量为空导致通配删除」的写法 | 全量 grep 结果（44 条） |
| 目标目录是否会被整体删 | `clone-all.ps1` 对非空 `-Dest` **拒绝执行**（`:229-235`），只删自己刚 clone 出的 `Join-Path $DestFull 'mindcraft'`；`restore-drill.ps1` 的 `$drillRoot` 由脚本自造（`:100` `tmp/drill-<stamp>`），非用户输入 | `clone-all.ps1:227-235,260-307`；`restore-drill.ps1:100,790-793` |
| junction 递归删除 | `e2e.ps1` 先摘 `libraries/versions/cache` 三个 junction 再 `-Recurse` 删（R6 #53：PS 5.1 会跟随 junction 删到真数据）；`provision.ps1` 删 junction 只用 `Directory::Delete`（`:186-192`） | `e2e.ps1:136-149`；`provision.ps1:185-193` |
| 备份完整性是否「真校验」 | 不是只看「文件在」：逐条目比对 `bytes` + `sha256`（`:259-270`），再 `ZipFile::OpenRead` 重算条目数（`:288-299`），并抽检 `.mca` 扇区表 / `level.dat` gzip 头（`:151-173`）；manifest 缺 `sha256`/`kind`/`source` 一律 FAIL（`:264,272-281`） | `verify-world-backup.ps1:240-330` |
| 备份是否拒绝「假绿灯」 | manifest 声明了 `world`/`bots` 而实际缺包 ⇒ FAIL（不再静默跳过）；`components` 与 `entries` 不一致 ⇒ FAIL；`skipped` 与「已备份」自相矛盾 ⇒ FAIL | `verify-world-backup.ps1:484-520` |
| 恢复演练是否验证「还原后可用」 | 不只解压：在隔离目录起真服务端（`:644`），断言 `Done (`（`:671`）、启动日志 ERROR=0（`:689`）、`RCON stop` 后出现 `All chunks are saved`（`:710`）、`server.properties` 确实来自备份而非合成（`:733`）、任务板 `integrity_check=ok` 且行数与 manifest 相等（`:609,625`）。共 15 条，`verdict` 还要求条数相符 | `restore-drill.ps1:569-765` |
| 演练是否污染生产数据 | 服务端目录与端口都用隔离值（`tmp/drill-*`、默认 25567/25568），且 `Test-PortFree` 先探测占用 | `restore-drill.ps1:99-102,127-133` |
| 明文口令进命令行/日志 | `rcon.password` 只从 `server.properties` 读入参数、**不打印**（`provision.ps1:492,525`）；`e2e.ps1` 每次随机口令且「不进仓库、不进日志」（`:158`）；`restore-drill` 用随机 `drill-*`；`backup-world` 默认把 `rcon.password` **脱敏为空**后入包并记入 `manifest.redacted` | `provision.ps1:492,525`；`e2e.ps1:158-161`；`restore-drill.ps1:102`；`backup-world.ps1:793-801,1016` |
| 备份里的凭据 | `excludeSecrets=true` 时**抹空**而非丢弃整份（保留可恢复性）+ manifest 记录策略来源；「带口令备份」时明确告警「备份目录属敏感数据」 | `backup-world.ps1:788-801,1007-1016,1031-1034` |
| 防火墙规则幂等与回读 | 先 `delete` 同名规则再 `add`（幂等），检查 `netsh` 退出码，加完**独立回读形态**（`Get-RconRuleState`），再核对「当前网络类别下是否真生效」（`Get-RconEffectiveness`）；不生效时 `start-panel` 拒绝启动 | `deny-rcon-25575-in.ps1:286-333` |
| `netsh delete` 失败 | 有意忽略（规则本来不存在时返回非 0），注释与代码一致 | `deny-rcon-25575-in.ps1:286` |
| compose 端口暴露 | 三个端口全部 `127.0.0.1:` 前缀（3000-3003 / 8080 / 25568），无 0.0.0.0 绑定 | `docker-compose.yml:39,44,55` |
| 容器是否 root | 镜像有 `chown node:node` + `USER node` + `HEALTHCHECK` + `CMD ["node","main.js"]`（PID 1 是 node，`docker stop` 的 SIGTERM 能到 `shutdownOnce()`） | `Dockerfile:114-123` |
| 构建上下文是否带凭据 | `.dockerignore` 白名单式收口（`.git`、`keys.json`、`*.token`、`**/*.token`、`.env*`、`profiles`、`*.db`、`*.log`…），Dockerfile 用**显式 COPY 清单**而非 `COPY . .` | `.dockerignore:15-120`；`Dockerfile:53-88` |
| compose 静态门禁 | `compose-gate.mjs` 真做严格 YAML 子集解析 + 同级重复键检测（重复 `environment` 会被宽松解析「只留最后一个」而静默丢键），并断言四个必需变量 | `compose-gate.mjs:92-176` |
| `compat.lock` 是否假装干净 | `--stamp` 如实记录 `dirty`（只看已跟踪文件），dirty 时 stderr 告警且 `--verify` **拒绝通过**；`web-dist` 与 `web/` 源码指纹不一致时拒绝写锁 | `compat-lock.mjs:171-187,390-397,454-459,612-614` |
| 原生命令退出码 | `release.ps1`/`provision.ps1`/`compose-smoke.ps1` 均走 `Invoke-Tool`/`Invoke-Capture` 并检查 `Code`；`git clone`、`npm ci`、`docker run`、`docker compose up` 全部判码；`provision` 读 java 版本时**临时**降 EAP 到 Continue 后立刻还原（`:118-124`） | `release.ps1`；`provision.ps1:118-124`；`compose-smoke.ps1:461-495` |
| `$ErrorActionPreference` 覆盖率 | 16 个主脚本中 14 个显式设 `Stop`；`lib/*.ps1` **全部刻意不设**（dot-source，随调用方）；调用方除 `start/stop-panel` 外都是 `Stop`（后者见 OPS-19） | 全量 grep 结果 |
| `.ps1` 编码 | 全部 `.ps1` 带 UTF-8 BOM（PowerShell 5.1 正确识别）；唯二无 BOM 的 `lib/node_toolchain.ps1`、`lib/rcon_exposure.ps1` 经逐字节核对**纯 ASCII**，不触发 5.1 的 ANSI 误读 | `head -c 3` + `LC_ALL=C grep '[^ -~]'` 均为 0 |
| 临时文件清理 | `provision.ps1` 的 JDK zip（`:294-296`）与 jar（`:449-451`）都在 `finally` 删；`restore-drill.ps1:180`、`verify-world-backup.ps1:527`、`e2e.ps1` 的临时目录同样 `finally` 兜底（`release.ps1` 的 `.env` 见 OPS-12） | 各行 |
| 备份产物不入库 | `.gitignore:25` `/backups/`、`:23` `tmp/`、`:50` `*.db` 均覆盖；`config/*.bak-*` 是唯一漏网（见 OPS-18） | `.gitignore:22-51` |

---

## 5. 建议修复顺序

1. **OPS-01**（数据完整性，唯一「高」）—— 烟测改副本挂载，改动小、收益直接。
2. **OPS-05 / OPS-06 / OPS-17**（备份保留与磁盘）—— 三者叠加才是「备份把盘写满」的完整链路，一起改、一起验。
3. **OPS-08 / OPS-07 / OPS-09**（ACL 链条）—— 体检失败要可见（08）、回滚要真能回（07）、判据别误报（09）；三条耦合，分开改容易互相打脸。
4. **OPS-11 / OPS-12**（落盘原子性、token 留存）—— 都是「中断即毁」的经典形态。
5. **OPS-02 / OPS-03 / OPS-04 / OPS-20**（compose 整体）—— 一轮 compose 改动一起做，改完跑 `compose-gate.mjs` + `compose-smoke.ps1`（注意先修 OPS-01 再跑）。
6. 其余「低」按顺手程度清理。

---

*本轮只读，未修改任何源码、配置或系统状态；未执行 provision / release / backup / install-backup-task / deny-rcon / restore-drill / compose-smoke 任何一个脚本。*

<#
.SYNOPSIS
    世界 + 机器人数据 + 服务端配置的一致性快照（OPS-012；R4 审计 B1/B2/B5/B6 + 覆盖缺口 + 双 bots 目录）。

.DESCRIPTION
    为什么需要这个脚本：
      报告盘点发现项目内可见的世界备份**停留在 10 月 18 日**，之后所有建造都没有快照，
      而且从来没有人验证过"备份真的能恢复"。CoreProtect 记录方块改动，**不能替代完整存档备份**
      （它不含实体/区块 NBT/玩家数据，也回不去到另一个时间点）。

    ═══ t7 修过的四个硬伤（保留） ═══
      B1 热备份物理上不可能：运行期 Paper 独占 `world/session.lock` 并缓存 `region/*.mca` 句柄，
         `Compress-Archive` 直接抛 IOException。所以默认 `-Mode Cold`：**检测到服务端在跑就显式拒绝**
         （exit 2）；`-Mode Hot` 要 `-Force` 才尝试。
      B5 `save-off` 一旦成功就置位；finally 只看该标志决定是否 `save-on`（flush 成败单独记录）。
      半成品：先写 `world-<stamp>.partial/`，manifest **最后写**，成功后再原子 rename；失败清理。
      假绿灯：manifest 记录清单摘要/计数，verify 逐项相等比对。

    ═══ t8 新增（这份文件的主体） ═══
      B6 **活跃 SQLite 库不能直接压**：直接拷 `board.sqlite` 会丢掉还在 `-wal` 里的提交 ——
         实测 `integrity_check` 仍为 `ok`，但 `shared` 表 1→0（静默回退）。现在统一用
         **`VACUUM INTO`** 落一份一致副本再入包；`-shm` 永不进包，`-wal` 的语义由快照消化。
         CoreProtect 的 `database.db` 是 WAL 模式，同样处理。

      覆盖缺口（旧脚本只备 4 项，恢复回来是"半成品服务器"）：
         · `plugins.zip`        —— 插件配置与数据库（**排除 `*.jar`**：53MB 可重新部署）
         · `server-config.zip`  —— server.properties / ops / whitelist / banned / usercache /
          **包内条目名一律是 `server-config/<rel>`**（rel 相对仓库根）：
            server-config/server/server.properties、server-config/config/backup.json
          恢复侧（scripts/restore-drill.ps1）必须**剥掉第一段 `server-config`** 才能落回
          drill/server/ 与 drill/config/。契约的唯一定义在 scripts/lib/zip_layout.ps1；
          R8 #3 的真实缺陷就是恢复侧没剥，于是配置落到 drill/server-config/...（详见该文件）。
                                   bukkit.yml / spigot.yml / commands.yml / help.yml / permissions.yml /
                                   server/config/**、仓库 config/**
         · `logs.zip`           —— `data/server/logs` 最近 N 天（`-LogDays`，默认 7）
         · `bots.zip`           —— 机器人记忆/历史/地图 + **任务板快照**
         · `world.zip` / `world_nether.zip` / `world_the_end.zip` —— 三个维度存档，
           路径一律经 `scripts/lib/repo_paths.ps1` 解析（见下面 t1/P0 一节）

      **双 bots 目录歧义**（根 `bots/` 与 `mindcraft/bots/`，`bot_paths.js:41-52`）：
         唯一真相是 **`mindcraft/bots`** —— mindserver 以 `-WorkingDirectory <repo>\mindcraft` 启动
         （`scripts/start-panel.ps1:245`），所以 `./bots` 解析到 `mindcraft/bots`。
         仓库根的 `bots/` 是历史遗留（`user_version=0`、`shared` 表 0 行，早就不迁移了）。
         现在 manifest 明确写出：`botsSource.canonical = 'mindcraft/bots'`、两个绝对路径、
         以及旧目录的处置说明；verify 会**拒绝**来源不是 `mindcraft/bots` 的备份（避免恢复到错库）。

    ═══ t1/P0（2026-11-20）：世界维度漏备份 + "缺主世界不算成功"硬闸门 ═══
      症状（真实发生）：11/19、11/20 两份备份 components=[bots, server-config]，
        三个世界全在 skipped 里 —— 恢复出来是**空服**，而报告写着"成功"。
      根因：脚本用 `Join-Path $root "server/<dim>"` 拼存档路径；11-16 根目录整理把服务端
        运行目录搬到 `data/server/`（repo_paths.ps1: server='data/server'）之后，那种拼法
        指向**不存在**的目录 ⇒ 三维度恒被判"从未生成"。同一处错误还让
        `session.lock` 热备检测（Get-WorldEvidence）一起失效 —— 它检查的也是假路径。
      现在：
        ① 三维度（world/world_nether/world_the_end）**只**经 `Get-RepoPath` 解析
           （逻辑名 serverWorld/serverWorldNether/serverWorldEnd），脚本里不再拼 "<dir>/<dim>"；
           plugins / logs / server.properties / server-config 的**源**同理。
        ② 硬闸门：主世界未进包（或进了个没有 level.dat 的同名空壳）⇒ FAIL + 非零退出 +
           `.partial/manifest.json` 记 `status=failed` + **不打印任何成功字样**；
           磁盘上存在却为空的其它维度同样拒绝（不存在=从没生成，属正常）。
        ③ 保留策略（keep 清理旧备份）只在「全部必需组件就绪 + manifest 写成功」之后执行 ——
           否则会出现"新备份没做成、旧备份已被删"的双输。
        ④ manifest 新增 `serverRoot` / `worldDimensions`（每个维度解析到的绝对路径+是否进包）/
           `worldGate` / `status`，verify 与恢复不再靠猜路径。
      注意：`server-config.zip` **包内**条目仍必须是 `server-config/server/<file>`（zip_layout
        契约，恢复侧按它剥一层）—— 包内前缀 `server/` 与仓库目录 `data/server/` 是两件事。

    安全边界：
      · 默认冷备：world 侧被占用（java/session.lock）就拒绝；任务板库被 mindserver 开着不拒绝，
        改为"复制前后比对 (大小,mtime) 零变更"来证明快照是同一时刻的（manifest.sourceQuiescent）。
      · `server.properties` 含 RCON 口令，默认按 `config/backup.json` 的 `excludeSecrets` 处理 ——
        ★ R6 #7-②（2026-11-10）：配置**永远读**，手动裸跑也算（以前只有 `-FromConfig` 才读，
          于是 README 教的那种裸跑会产出含明文口令的备份）。
          `excludeSecrets=true`（默认）⇒ 文件仍入包，但 `rcon.password` 抹空，
          manifest 记 `containsSecrets=false` 并在 `redacted` 里说明动了哪个字段；
          要带明文口令必须**显式** `-IncludeSecrets`，此时 manifest 记 `containsSecrets=true`
          并警告备份目录属敏感数据。两个参数同时给 ⇒ 直接 exit 1（不猜用户想要哪个）。
      · 不删除任何非本脚本产出的目录（旧备份目录必须含 manifest.json 才参与保留策略）。

.PARAMETER OutDir
    备份根目录，默认 <repo>/backups。

.PARAMETER Keep
    保留最近多少个 world-* 备份，合法区间 **1-365**。不传则取 `config/backup.json` 的 `keep`（缺省 7）。
    ★ OPS-05（2026-11-15）：**0 已不再是合法值**。旧版本的 `keep=0` 校验通过、但保留策略写的是
      `if ($Keep -gt 0)` ⇒ 真实效果是「**永不清理**」，与 `0` 的字面含义正好相反（配置里写着 0 就是
      假证据）。现在 0 会在读取侧被判为非法（config）或在参数绑定处直接报错（命令行），
      想只留很少几份就写 1。只清理**含 manifest.json** 的目录。

.PARAMETER Mode
    Cold（默认，推荐）：服务端在跑就拒绝。Hot：需要 -Force，预期失败但保证 save-on。

.PARAMETER Force
    Hot 模式的二次确认开关。

.PARAMETER KeepPartial
    失败时保留 `*.partial` 目录（便于排查），默认删除。

.PARAMETER WaitLockSec
    冷备检测到 world 侧被占用时，最多等待多少秒再复查（默认 0 = 立即拒绝）。

.PARAMETER LogDays
    `data/server/logs` 只备份最近多少天（默认 7；0 = 不备份日志）。

.PARAMETER ExcludeSecrets
    `server/server.properties` 里的 `rcon.password` 抹空后入包（其余设置全保留，保证可恢复）。
    不传则按 `config/backup.json` 的 `excludeSecrets`（默认 true ⇒ 抹空）。

.PARAMETER IncludeSecrets
    显式要求**带明文 RCON 口令**备份（覆盖 `config/backup.json`）。与 `-ExcludeSecrets` 互斥。
    默认不会给你明文口令 —— 想要就得明说。

.PARAMETER FromConfig
    自动备份模式（停止面板 / 每日计划任务用）：`enabled=false` 时跳过并记日志，退出码 **4**
    （不是 0：跳过 ≠ 成功，上层据此记 SKIP 而非 OK，见 R6 #51）。
    手动备份**不需要**它 —— 配置永远会被读取，只是手动跑不会因为 `enabled=false` 被拦下。

.EXAMPLE
    # 手动冷备（先关服）。会读 config/backup.json：keep / excludeSecrets 都生效
    powershell -ExecutionPolicy Bypass -File scripts\backup-world.ps1

.EXAMPLE
    # 手动冷备，但这次要把明文 RCON 口令一起备（默认不会，必须显式说）
    powershell -ExecutionPolicy Bypass -File scripts\backup-world.ps1 -IncludeSecrets

.NOTES
    退出码：0 成功；1 失败（**包括世界组件闸门拒绝**：主世界没进包时不产出备份）；
            2 拒绝（服务端在跑，需先关服）；3 拒绝（Hot 未加 -Force）；
            4 跳过（-FromConfig 模式下 config/backup.json 的 enabled=false —— 这是"没备份"，不是"备份成功"，R6 #51）。
#>
[CmdletBinding()]
param(
    [string]$OutDir,
    # ★ OPS-05：0 不再合法（它以前的真实语义是"永不清理"）。想只留 1 份请写 1。
    [ValidateRange(1, 365)][int]$Keep = 7,
    [ValidateSet('Cold', 'Hot')][string]$Mode = 'Cold',
    [switch]$Force,
    [switch]$KeepPartial,
    [int]$WaitLockSec = 0,
    [int]$LogDays = 7,
    [switch]$ExcludeSecrets,
    # 显式要求"带明文 RCON 口令"备份（覆盖 config/backup.json 的 excludeSecrets=true）
    [switch]$IncludeSecrets,
    # ★ R8 #6：只备份"当前世界"那一份任务板（默认备份**全部**世界的板）。
    #   多存档并存是运行时的正常状态（bots/_worlds/<id>/_board/），不是错误 ——
    #   以前脚本在这里 throw，导致保留第二个存档后每次备份都失败。
    [switch]$OnlyCurrentWorld,
    # 自动备份模式（停服后备份 / 每日计划任务）：enabled=false ⇒ 跳过并记日志
    [switch]$FromConfig
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

# ★ P0（2026-11-20）：**世界维度漏备份**的根因就在这里。
#   以前世界路径是 `Join-Path $root "server/$dim"`，而 11-16 根目录整理把服务端运行目录
#   搬到了 `data/server/`（scripts/lib/repo_paths.ps1 的 server='data/server'）。
#   于是三维度的源目录全部"不存在" ⇒ 每份备份都把它们记进 skipped，产出
#   components=[bots,server-config] 的"成功"备份（11/19、11/20 就是这样，恢复出来是空服）。
#   现在：布局只有一个真源，三维度一律经 Get-RepoPath 解析，脚本里不再拼 '<dir>/<dim>'。
$pathsLib = Join-Path $PSScriptRoot 'lib/repo_paths.ps1'
if (-not (Test-Path -LiteralPath $pathsLib)) { throw "缺少路径布局库：$pathsLib" }
. $pathsLib
# repo_paths.ps1 是库，自带 Set-StrictMode -Version Latest；dot-source 会把严格模式带进
# 本脚本当前作用域，而本脚本大量使用 $hash.MaybeKey 这种"取不存在的键"写法
# （严格模式下直接抛）。就地关回去，保持本脚本原有语义。
Set-StrictMode -Off

# 逻辑名 → 维度叶子目录名：**唯一映射表**（世界相关的每条路径都从它派生）
$worldDimSpecs = @(
    [ordered]@{ Leaf = 'world'; Logical = 'serverWorld'; Required = $true }   # 主世界：硬闸门
    [ordered]@{ Leaf = 'world_nether'; Logical = 'serverWorldNether'; Required = $false }
    [ordered]@{ Leaf = 'world_the_end'; Logical = 'serverWorldEnd'; Required = $false }
)

$serverDir = Get-RepoPath 'server' -Root $root
$serverRel = $null   # 仓库相对路径（诊断/manifest 用），下面 Get-RepoRel 定义后填充
# ★ 包内前缀，**不是仓库路径**：server-config.zip 的条目必须是 `server-config/server/<file>`，
#   恢复侧（scripts/lib/zip_layout.ps1）剥掉第一段 Leaf 后落回 drill/server/。
#   11-16 之后仓库侧是 data/server/，两者不再是同一个字符串 —— 所以显式分开，
#   谁也别指望"包内前缀 == 仓库目录"。
$configPkgRoot = 'server'

# RCON 只有一份实现（scripts/lib/rcon.ps1）：auth 正文=密码、且必须校验应答。
# 老的自制实现在真实 Paper 上从未通过认证（type=3 正文发的是命令），save-off/save-on 全部空转。
$rconLib = Join-Path $PSScriptRoot 'lib/rcon.ps1'
if (-not (Test-Path -LiteralPath $rconLib)) { throw "缺少 RCON 库：$rconLib" }
. $rconLib

# ★ P2-7："这个 java 是不是本项目服务端"只有一份判据（scripts/lib/server_proc.ps1）。
$procLib = Join-Path $PSScriptRoot 'lib/server_proc.ps1'
if (-not (Test-Path -LiteralPath $procLib)) { throw "缺少进程判据库：$procLib" }
. $procLib

# ★ R8 #6/#7：任务板库"怎么找"只有一份判据（scripts/lib/board_paths.ps1）——
#   照抄运行时（world_store.js）的"当前世界优先"：世界目录的 world-id.json → _worlds/<id>/_board/，
#   多存档并存时**不是错误**（备份默认全部备份），旧位置 bots/_board 仍作兼容回退。
$boardLib = Join-Path $PSScriptRoot 'lib/board_paths.ps1'
if (-not (Test-Path -LiteralPath $boardLib)) { throw "缺少板库路径判据库：$boardLib" }
. $boardLib

# ── 备份配置（config/backup.json）────────────────────────────────────
# ★ R6 #7-②（2026-11-10）：以前配置**只有 -FromConfig 才读**，而 README 教的是裸跑
#   （`powershell -File scripts\backup-world.ps1`）⇒ 人工备份永远不读 excludeSecrets，
#   会产出**含明文 RCON 口令**的备份。现在配置**永远**读：
#     · 手动裸跑：keep / excludeSecrets 照样生效，但**不**受 enabled=false 拦截
#                 （总开关只关"自动备份"；手动备份是用户明确要求）；
#     · -FromConfig：停服后自动备份 / 每日计划任务用，enabled=false ⇒ 跳过（exit 0）并记日志；
#     · 命令行永远优先：-Keep / -ExcludeSecrets / -IncludeSecrets，用 $PSBoundParameters 判断，
#       不靠默认值猜。想要明文口令必须显式 -IncludeSecrets。
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'lib/backup_config.ps1'))) {
    throw "缺少备份配置库：$(Join-Path $PSScriptRoot 'lib/backup_config.ps1')"
}
. (Join-Path $PSScriptRoot 'lib/backup_config.ps1')
$backupCfg = Get-BackupConfig -Root $root
foreach ($w in $backupCfg.warnings) { Write-Host "WARN $w" -ForegroundColor Yellow }

if ($FromConfig -and -not $backupCfg.enabled) {
    # ★ R6 #51（2026-11-11）：这里原来 `exit 0` —— 于是"总开关关着、根本没备份"和
    #   "备份成功"在退出码上完全一样，上层（scripts/lib/backup_config.ps1）就照抄一句
    #   `OK 停服后自动备份成功` 进 backup-auto.log。日志里同时出现 SKIP 与 OK，
    #   与 #10 叠加就是"以为有备份"的完整链条。
    #   现在：跳过用独立退出码 4，上层据此记 SKIP 而不是 OK。
    Write-Host 'SKIP 自动备份已关闭（config/backup.json enabled=false）—— 本次不备份（exit 4）' -ForegroundColor Yellow
    Write-BackupAutoLog -Root $root -Level 'SKIP' -Message '计划任务/自动备份跳过：总开关 enabled=false（exit 4，不是成功）'
    exit 4
}
if (-not $FromConfig -and -not $backupCfg.enabled) {
    Write-Host '注意：config/backup.json 的 enabled=false 只关"自动备份"；本次是手动备份，继续执行。' -ForegroundColor DarkGray
}

if (-not $PSBoundParameters.ContainsKey('Keep')) { $Keep = $backupCfg.keep }

if ($ExcludeSecrets -and $IncludeSecrets) {
    Write-Host 'FAIL -ExcludeSecrets 与 -IncludeSecrets 互斥，请只留一个（不带任何就是按 config/backup.json）。' -ForegroundColor Red
    exit 1
}
# ★ SEC-04：`-ExcludeSecrets:$false` 也是"放宽口令脱敏"，但它读起来像"关掉脱敏开关"，
#   与 `-IncludeSecrets` 的表达力完全不在同一档。为了只留一个意图通道，这条也拒绝。
if ($PSBoundParameters.ContainsKey('ExcludeSecrets') -and -not $ExcludeSecrets -and -not $IncludeSecrets) {
    Write-Host 'FAIL -ExcludeSecrets:$false 不是"要带明文口令"的写法，请改用 -IncludeSecrets（意图明确、manifest 会记来源）。' -ForegroundColor Red
    exit 1
}
$secretsSource = 'config/backup.json'
if ($IncludeSecrets) {
    $ExcludeSecrets = $false
    $secretsSource = '命令行 -IncludeSecrets（显式要求带明文口令）'
}
elseif ($PSBoundParameters.ContainsKey('ExcludeSecrets')) {
    $secretsSource = $(if ($ExcludeSecrets) { '命令行 -ExcludeSecrets' } else { '命令行 -ExcludeSecrets:$false' })
}
else {
    # ★ SEC-04（2026-11-15）：配置文件**只准更严**。任何来自 config/backup.json 的
    #   "放宽口令脱敏"请求（`excludeSecrets: false`）一律**拒绝执行**，而不是照做：
    #   改一行 JSON 就能让下一次自动备份把明文 rcon.password 打进 backups/（而 backups/
    #   对 Authenticated Users 可写可读），这是一条**不需要管理员**的提权链。
    #   要带明文口令只有一个入口：命令行显式 `-IncludeSecrets`（人在场、有意图、会留痕）。
    if ($backupCfg.secretsRelaxRequested -and -not $PSBoundParameters.ContainsKey('ExcludeSecrets')) {
        Write-Fail '拒绝执行：config/backup.json 里的 excludeSecrets=false 不被接受（配置文件只允许"更严"的方向）。'
        Write-Host '     为什么：配置可被本机任意用户改写，允许它放宽口令脱敏 = 任何人都能让下一次自动备份' -ForegroundColor Yellow
        Write-Host '             把 server.properties 的明文 RCON 口令打进 backups/（那里对本机用户可读）。' -ForegroundColor Yellow
        Write-Host '     修法（二选一）：' -ForegroundColor Cyan
        Write-Host '       · 把 config/backup.json 的 excludeSecrets 改回 true（推荐）；' -ForegroundColor Cyan
        Write-Host '       · 确实要带明文口令：命令行显式加 -IncludeSecrets（本次是人工操作、会记录在 manifest.secretsPolicy）。' -ForegroundColor Cyan
        exit 1
    }
    $ExcludeSecrets = [bool]$backupCfg.excludeSecrets
}

Write-Host ("配置：{0}（{1}）keep={2}" -f $backupCfg.configPath,
        $(if ($backupCfg.fromFile) { '已读取' } else { '文件缺失/损坏 ⇒ 用默认值' }), $Keep) -ForegroundColor DarkGray
Write-Host ("口令：excludeSecrets={0}（来源：{1}）" -f [bool]$ExcludeSecrets, $secretsSource) -ForegroundColor DarkGray
if ($FromConfig) {
    Write-Host ("自动备份配置：enabled={0} dailyAt={1}" -f $backupCfg.enabled, $backupCfg.dailyAt) -ForegroundColor DarkGray
}
if (-not $OutDir) { $OutDir = Get-RepoPath 'backups' -Root $root }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$finalName = "world-$stamp"
$partialName = "$finalName.partial"

function Write-Step([string]$msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Write-Info([string]$msg) { Write-Host "    $msg" -ForegroundColor DarkGray }
function Write-Warn2([string]$msg) { Write-Host "WARN $msg" -ForegroundColor Yellow }
function Write-Fail([string]$msg) { Write-Host "FAIL $msg" -ForegroundColor Red }

# 绝对路径 → 仓库相对 POSIX 路径（manifest/source 字段一律用这种形式：人可读、跨盘可读）
function Get-RepoRel([string]$Abs) {
    $a = ([System.IO.Path]::GetFullPath($Abs)).Replace('\', '/')
    $r = ([System.IO.Path]::GetFullPath($root)).Replace('\', '/')
    if ($a.StartsWith($r + '/')) { return $a.Substring($r.Length + 1) }
    return $a
}
$serverRel = Get-RepoRel $serverDir


# ── 通用工具 ────────────────────────────────────────────────────────
function Get-TextSha256([string]$Text) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
        return (($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') }) -join '')
    } finally { $sha.Dispose() }
}

function Get-FileSha256Shared([string]$Path) {
    # 与 Get-FileHash 等价，但以 FileShare.ReadWrite 打开：任务板库可能被 mindserver 开着
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        try { $hash = $sha.ComputeHash($fs) } finally { $fs.Dispose() }
        return (($hash | ForEach-Object { $_.ToString('x2') }) -join '')
    } finally { $sha.Dispose() }
}

# ★ PERF-11（2026-11-15）：把"边复制边算哈希"做成一个函数 —— 同一份字节**只读一遍**。
#   以前 SQLite 快照与抽样条目各要一次额外的全量读（Get-FileSha256Shared / Get-FileHash）。
#   现在写入 zip 的那一趟顺手算出来，哈希值直接进 manifest。
function Copy-StreamHashed($In, $Out) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $buf = New-Object byte[] (64 * 1024)
        while ($true) {
            $n = $In.Read($buf, 0, $buf.Length)
            if ($n -le 0) { break }
            [void]$sha.TransformBlock($buf, 0, $n, $null, 0)
            $Out.Write($buf, 0, $n)
        }
        [void]$sha.TransformFinalBlock((New-Object byte[] 0), 0, 0)
        return (($sha.Hash | ForEach-Object { $_.ToString('x2') }) -join '')
    } finally { $sha.Dispose() }
}

function Test-PathLocked([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    # ★ P0（2026-11-20）：用 **只读 + FileShare.None** 判"有没有别人开着"。
    #   以前用 ReadWrite 打开 —— 而 data/server/** 的 ACL 是只读的（scripts/harden-*-acl 收紧过），
    #   于是一次 UnauthorizedAccessException 就被当成"被独占"：
    #     实测 data/server/world/session.lock 用 ReadWrite 打开=拒绝访问，用 Read 打开=成功，
    #     说明**根本没有进程持有它**（只是本进程没写权限）。
    #   修好世界路径之后这条误判才第一次生效（以前路径指向不存在的目录，检查恒为 false）——
    #   后果是所有冷备都被"请先关服"挡住。所以这里必须把"没权限"和"被占用"分开：
    #     · Read + None 成功        ⇒ 没被任何进程持有
    #     · UnauthorizedAccess     ⇒ 权限问题，不是占用（不阻止冷备）
    #     · IOException/Sharing    ⇒ 真有进程持有（服务端在跑）
    try {
        $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)
        $fs.Dispose()
        return $false
    } catch [System.UnauthorizedAccessException] {
        return $false
    } catch {
        return $true
    }
}

# ★ OPS-06（2026-11-15）：备份与存档**同盘**，写满时最先受害的是 Minecraft 存档；
#   而"保留策略到底删没删"以前没有任何判据。取剩余空间只有这一处实现。
function Get-FreeSpaceBytes([string]$Path) {
    try {
        $full = (Resolve-Path -LiteralPath $Path).Path
        $vol = [System.IO.Path]::GetPathRoot($full)
        $di = New-Object System.IO.DriveInfo($vol)
        return [int64]$di.AvailableFreeSpace
    } catch { return [int64](-1) }
}

function Format-Bytes([int64]$n) {
    if ($n -lt 0) { return '未知' }
    if ($n -ge 1GB) { return ('{0:N2} GB' -f ($n / 1GB)) }
    if ($n -ge 1MB) { return ('{0:N1} MB' -f ($n / 1MB)) }
    return ('{0:N0} KB' -f ($n / 1KB))
}

function Get-WorldEvidence {
    # 世界侧硬闸门：Paper 在跑就必然压不动（B1）。空 = 世界是静止的。
    # ★ P0：锁文件也经 repo_paths 解析。以前这里是 Join-Path $root "server/<dim>/session.lock"，
    #   指向不存在的路径 ⇒ Test-PathLocked 恒 false ⇒ **"服务端在跑就拒绝"这条保护也跟着失效**
    #   （同一处路径错误的第二个受害者：不只少备份，还会真的去压活动存档）。
    $ev = @()
    foreach ($spec in $worldDimSpecs) {
        $dimAbs = Get-RepoPath $spec.Logical -Root $root
        $lock = Join-Path $dimAbs 'session.lock'
        if (Test-PathLocked $lock) { $ev += "session.lock 被独占：$(Get-RepoRel $lock)" }
    }
    # P2-7：只认**本项目** server.jar 的 java（别的 MC 装 / 普通 java 不算占用）；session.lock 仍是硬闸门。
    try {
        $procs = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='java.exe' OR Name='javaw.exe'" -ErrorAction Stop)
        foreach ($p in @(Get-OwnServerJava -ProjectRoot $root -ProcessTable $procs)) {
            $ev += "本项目服务端进程 PID=$($p.ProcessId)：$([string]$p.CommandLine)"
        }
    } catch {
        # 读不到命令行时不拿"所有 java"当占用（那正是 P2-7 的缺陷）；服务端在跑必然独占 session.lock。
        Write-Host '  WARN 读不到进程命令行（CIM 不可用）：只靠 session.lock 判断服务端是否在跑' -ForegroundColor Yellow
    }
    return $ev
}

# P1（真机验收发现，2026-11-13）/ R8 #6（2026-11-14）：任务板库的位置与"哪一份是当前世界"
# 现在统一由 scripts/lib/board_paths.ps1 判据（照抄 world_store.js 的当前世界优先规则）。
# 本脚本原来的 Resolve-BotsBoardPath 在"多于一个板库"时直接判错，而多存档并存正是运行时的
# 正常状态 ⇒ 用户保留第二个存档后每次备份都失败（报错还让用户"显式指定"，脚本并没有那个参数）。
# 现在：Resolve-BoardSelection 返回全部候选 + 当前世界那一份；默认全部备份。
# ★ R8 #6：只报"哪个板库被占用"，**不**参与拒绝理由；多档并存时逐个看。

function Get-OpenDbHandles {
    # 只是"谁还开着任务板库"的信息，**不**作为拒绝理由（一致性由 quiescence 证明兜底）
    $out = @()
    $botsRoot2 = Join-Path $root 'mindcraft/bots'
    $sel2 = Resolve-BoardSelection -BotsDir $botsRoot2 -Root $root
    foreach ($b2 in @($sel2.Boards)) {
        if (Test-PathLocked $b2.Abs) { $out += ('mindcraft/bots/' + $b2.Rel) }
    }
    return $out
}

function Get-QuiescenceMap([object[]]$Files) {
    $map = @{}
    foreach ($f in $Files) { $map[$f.Rel] = "$($f.Size)|$($f.MTimeUtc)" }
    return $map
}

function Get-FileEntry([string]$FullPath, [string]$Rel) {
    $fi = Get-Item -LiteralPath $FullPath
    return [pscustomobject]@{ FullName = $fi.FullName; Rel = $Rel; Size = [int64]$fi.Length; MTimeUtc = $fi.LastWriteTimeUtc.Ticks }
}

function Get-FileList([string]$Dir) {
    $dirFull = (Resolve-Path -LiteralPath $Dir).Path.TrimEnd('\', '/')
    $out = New-Object System.Collections.Generic.List[object]
    foreach ($f in @(Get-ChildItem -LiteralPath $dirFull -Recurse -File -Force -ErrorAction Stop)) {
        $rel = $f.FullName.Substring($dirFull.Length + 1).Replace('\', '/')
        $out.Add([pscustomobject]@{ FullName = $f.FullName; Rel = $rel; Size = [int64]$f.Length; MTimeUtc = $f.LastWriteTimeUtc.Ticks })
    }
    return $out.ToArray()
}

function Get-ExclusionReason([string]$Rel) {
    $leafName = ($Rel -split '/')[-1]
    if ($leafName -eq 'session.lock') { return 'session.lock：服务端运行期的独占锁文件，恢复后由服务端重建' }
    if ($leafName -like '*-shm') { return '*-shm：SQLite 共享内存索引，可重建（恢复时只还原 db + -wal）' }
    if ($leafName -like '*.jar') { return '*.jar：插件/服务端 jar 可重新下载（约 53MB），恢复时按同名部署即可' }
    return $null
}

# ── SQLite：一致性快照 + 只读查询（node:sqlite 优先，python 兜底）────
$script:sqlHelperDir = $null
# 上一次 node/python 的失败原因（Invoke-Sqlite 写入，抛错时带出来 —— 不再只剩一句"都可用吗？"）
$script:lastSqlError = $null
function Get-SqlHelper {
    if ($script:sqlHelperDir) { return $script:sqlHelperDir }
    $dir = Join-Path ([System.IO.Path]::GetTempPath()) ('wbackup-sql-' + [guid]::NewGuid().ToString('n').Substring(0, 8))
    New-Item -ItemType Directory -Force -Path $dir | Out-Null

    $js = @'
const { DatabaseSync } = require('node:sqlite');
const dbPath = process.argv[2];
const mode = process.argv[3];
if (mode === 'vacuum') {
  const dest = process.argv[4];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec("VACUUM INTO '" + dest.replace(/'/g, "''") + "'");
  db.close();
  console.log(JSON.stringify({ ok: true }));
} else {
  const ro = mode === 'ro';
  const db = new DatabaseSync(dbPath, { readOnly: ro });
  const uv = db.prepare('PRAGMA user_version').get().user_version;
  const ic = db.prepare('PRAGMA integrity_check').all().map(r => Object.values(r)[0]).join(';');
  const tables = {};
  const want = (process.argv[4] || '').split(',').filter(Boolean);
  for (const t of want) {
    try { tables[t] = db.prepare('select count(*) as c from "' + t + '"').get().c; } catch (e) { tables[t] = null; }
  }
  console.log(JSON.stringify({ userVersion: uv, integrity: ic, tables }));
  db.close();
}
'@
    Set-Content -LiteralPath (Join-Path $dir 'q.js') -Value $js -Encoding UTF8

    $py = @'
import json, sqlite3, sys
p, mode = sys.argv[1], sys.argv[2]
if mode == 'vacuum':
    dest = sys.argv[3].replace('\\', '/')
    c = sqlite3.connect('file:' + p.replace('\\', '/') + '?mode=ro', uri=True)
    c.execute("VACUUM INTO ?", (dest,))
    c.close()
    print(json.dumps({'ok': True}))
else:
    uri = 'file:' + p.replace('\\', '/') + ('?mode=ro' if mode == 'ro' else '')
    c = sqlite3.connect(uri, uri=True)
    out = {'userVersion': c.execute('pragma user_version').fetchone()[0],
           'integrity': ';'.join(r[0] for r in c.execute('pragma integrity_check')),
           'tables': {}}
    for t in [x for x in sys.argv[3].split(',') if x]:
        try:
            out['tables'][t] = c.execute('select count(*) from "' + t + '"').fetchone()[0]
        except Exception:
            out['tables'][t] = None
    print(json.dumps(out))
    c.close()
'@
    Set-Content -LiteralPath (Join-Path $dir 'q.py') -Value $py -Encoding UTF8

    $script:sqlHelperDir = $dir
    return $dir
}

function Remove-SqlHelper {
    if ($script:sqlHelperDir) {
        Remove-Item $script:sqlHelperDir -Recurse -Force -ErrorAction SilentlyContinue
        $script:sqlHelperDir = $null
    }
}

function Invoke-Sqlite {
    param([string]$DbPath, [ValidateSet('ro', 'rw', 'vacuum')][string]$Mode = 'ro', [string]$Dest, [string[]]$Tables = @())
    $dir = Get-SqlHelper
    $tblArg = ($Tables -join ',')

    # ★ P0 附带修（2026-11-20）：以前 node/python 的 stderr 被 `2>$null` 丢掉，失败时只剩
    #   一句"VACUUM INTO 失败（node:sqlite / python 都可用吗？）"——真正的原因（哪个库打不开、
    #   权限还是 WAL）一行都看不到，排查只能靠猜。现在把两边 stderr 收进 $script:lastSqlError，
    #   失败时由调用方报出来。用 2>&1 收成数据（不是终止错误），所以不会再被
    #   $ErrorActionPreference='Stop' 变成 NativeCommandError 提前炸掉。
    $script:lastSqlError = $null
    foreach ($tool in @('node', 'python')) {
        $cmd = Get-Command $tool -ErrorAction SilentlyContinue
        if (-not $cmd) { continue }
        $scriptName = if ($tool -eq 'node') { 'q.js' } else { 'q.py' }
        $a = @((Join-Path $dir $scriptName), $DbPath, $Mode)
        if ($Mode -eq 'vacuum') { $a += $Dest } else { $a += $tblArg }
        # ★ 关键细节：stderr 用 `2>$errFile` 落到文件，**不要**用 2>&1 或 2>$null。
        #   本脚本 $ErrorActionPreference='Stop'：native 命令往 stderr 写东西时 PowerShell 会把它
        #   包装成 ErrorRecord，Stop 下直接变成**终止错误** —— 于是"VACUUM 失败"还没走到兜底
        #   分支脚本就炸了（实测：q.js:7 unable to open database file 以异常形式抛出，
        #   连"源目录只读就复制再 VACUUM"的兜底都没机会执行）。写文件则拿得到原文，也不抛。
        $errFile = Join-Path $dir ("stderr-$tool.txt")
        if (Test-Path -LiteralPath $errFile) { Remove-Item -LiteralPath $errFile -Force -ErrorAction SilentlyContinue }
        # ★ 还有第二个坑（实测）：即使把 stderr 重定向到文件，PS 5.1 在
        #   $ErrorActionPreference='Stop' 下仍会把 native 进程的 stderr **当成终止错误抛出**
        #   （q.js:7 unable to open database file 就是这样做成异常的，连兜底分支都进不去）。
        #   所以调用这一句时临时把 EAP 降成 Continue，回来立刻恢复 —— 只影响这一条语句。
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            $out = & $cmd.Path @a 2>$errFile
        } finally {
            $ErrorActionPreference = $prevEap
        }
        $errText = ''
        if (Test-Path -LiteralPath $errFile) {
            # 不用 `(Get-Content -Raw) -replace ...`：那个表达式在本机 PS 5.1 上会退化成数组，
            # 于是 .Trim() 抛 "[System.Object[]] does not contain a method named 'Trim'"。
            # 拆成显式两步，类型是确定的。
            $raw = Get-Content -LiteralPath $errFile -Raw
            if ($null -ne $raw) { $errText = ([string]$raw).Replace("`r", '').Trim() }
        }
        if ($LASTEXITCODE -eq 0 -and $out) { return ($out | Out-String | ConvertFrom-Json) }
        $why = $(if ($errText) { ($errText -split "`n" | Where-Object { $_ } | Select-Object -First 3) -join ' | ' } else { "exit=$LASTEXITCODE，无 stderr" })
        $script:lastSqlError = "$tool 失败：$why"
    }
    return $null
}

function New-SqliteSnapshot {
    # VACUUM INTO 出一份一致副本：把 -wal 里未 checkpoint 的提交也包含进去（B6 的解法）
    param([string]$SrcDb, [string]$DestDb, [string[]]$Tables = @())
    if (Test-Path -LiteralPath $DestDb) { Remove-Item -LiteralPath $DestDb -Force }

    $copyNote = $null
    $r = Invoke-Sqlite -DbPath $SrcDb -Mode 'vacuum' -Dest $DestDb
    if (-not $r -or -not $r.ok) {
        # ★ P0 附带修（2026-11-20）：**只读源目录**下 VACUUM 必然失败，必须先绕过去。
        #   实测：WAL 模式的库以 mode=ro 打开时，SQLite 要在**源目录**里建 -shm；
        #   源目录只读（存档/插件目录被 harden-credentials-acl 收紧、或本来就是只读挂载）
        #   ⇒ 报 "unable to open database file"（node 与 python 一样，不是驱动问题）。
        #   备份场景里"源只读"很正常，所以这里退一步：
        #     ① 把源库（连同 -wal/-shm）**字节级**复制到可写临时目录；
        #     ② 从副本 VACUUM INTO 出快照（副本目录可写，-shm 能建）；
        #     ③ 复制前后比对源的 (大小,mtime)：变了就说明源在动，照样拒绝 —— 一致性不打折。
        $why = $script:lastSqlError
        $srcDir = Split-Path -Parent $SrcDb
        $writable = $true
        try {
            $probe = Join-Path $srcDir ('.wbackup-write-probe-' + [guid]::NewGuid().ToString('n').Substring(0, 6))
            Set-Content -LiteralPath $probe -Value 'x' -ErrorAction Stop
            Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
        } catch { $writable = $false }

        if (-not $writable) {
            $before = @(Get-Item -LiteralPath $SrcDb, "$SrcDb-wal", "$SrcDb-shm" -ErrorAction SilentlyContinue |
                    ForEach-Object { "$($_.Length)|$($_.LastWriteTimeUtc.Ticks)" })
            $copyDb = "$DestDb.source-copy.db"
            Copy-Item -LiteralPath $SrcDb -Destination $copyDb -Force
            foreach ($suffix in @('-wal', '-shm')) {
                if (Test-Path -LiteralPath "$SrcDb$suffix") { Copy-Item -LiteralPath "$SrcDb$suffix" -Destination "$copyDb$suffix" -Force }
            }
            $after = @(Get-Item -LiteralPath $SrcDb, "$SrcDb-wal", "$SrcDb-shm" -ErrorAction SilentlyContinue |
                    ForEach-Object { "$($_.Length)|$($_.LastWriteTimeUtc.Ticks)" })
            if (($before -join ';') -ne ($after -join ';')) {
                throw "源库在复制期间发生了变化（$SrcDb）→ 快照不是同一时刻，拒绝出报告"
            }
            $r = Invoke-Sqlite -DbPath $copyDb -Mode 'vacuum' -Dest $DestDb
            $copyNote = "源目录只读 ⇒ 先字节级复制再 VACUUM INTO（$why）"
            foreach ($suffix in @('', '-wal', '-shm')) {
                Remove-Item -LiteralPath "$copyDb$suffix" -Force -ErrorAction SilentlyContinue
            }
        }
    }
    if (-not $r -or -not $r.ok) { throw "VACUUM INTO 失败：$SrcDb → $DestDb（$($script:lastSqlError)）" }
    if (-not (Test-Path -LiteralPath $DestDb)) { throw "VACUUM INTO 没有产出文件：$DestDb" }

    $q = Invoke-Sqlite -DbPath $DestDb -Mode 'ro' -Tables $Tables
    if (-not $q) { throw "无法校验快照：$DestDb（$($script:lastSqlError)）" }
    if ($q.integrity -ne 'ok') { throw "快照 integrity_check 不是 ok（$($q.integrity)）：$DestDb" }
    $tbl = [ordered]@{}
    foreach ($t in $Tables) { $tbl[$t] = $q.tables.$t }
    return [ordered]@{
        method      = 'VACUUM INTO'
        dest        = $DestDb
        bytes       = [int64](Get-Item -LiteralPath $DestDb).Length
        # ★ PERF-11：这里**不再**算 sha256（那是额外一次全量读）。哈希在把这份快照
        #   写进 zip 的那一趟顺带算出来（New-WorldZip 的 ReplaceHashes），
        #   由调用方回填到 manifest 的 databases 元数据里。没回填 = 备份没走完（manifest 也没写）。
        sha256      = $null
        userVersion = [int64]$q.userVersion
        tables      = $tbl
        integrity   = [string]$q.integrity
        # 快照怎么来的：默认空；源目录只读时会写"先复制再 VACUUM"的说明（可回查）
        copyFallback = $copyNote
    }
}

# ── zip：流式写入 + 从 zip 反读清单 ─────────────────────────────────
# ★ 包内路径契约（R8 #3，唯一定义见 scripts/lib/zip_layout.ps1）：
#   本函数把每个条目写成 "<Leaf>/<rel>" —— **Leaf 前缀是契约的一部分，不能省**。
#   恢复侧按"第一段恰好等于 Leaf 才剥"还原；server-config 是唯一需要剥的组件
#   （它的 rel 以 server/ 或 config/ 开头，剥完正好是仓库布局）。
#   所以：想改条目布局的人必须同时改 lib 与 restore-drill，并跑
#   scripts/tests/zip-layout-contract.ps1 —— 只改一边就是 R8 #3 那种"两边各说各话"。
function New-WorldZip {
    param([string]$Leaf, [string]$ZipPath, [object[]]$Files, [hashtable]$Replace = @{})

    Add-Type -AssemblyName System.IO.Compression -ErrorAction SilentlyContinue
    Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue

    # ★ PERF-11：抽样清单（"证据少一点、但每个字节只读一遍"）。
    #   默认校验（verify-world-backup.ps1 不加 -Deep）只比这几条的 SHA256；
    #   要逐字节校验整包时加 -Deep（那时才做整包哈希 + 逐条目哈希）。
    #   抽样规则是确定的（不是随机）：level.dat → server.properties → 第一个 ≤8MB 的普通文件，
    #   最多 3 条 —— 这样"同一份备份每次算出来的 sampleHashes 都一样"，可复核。
    $sampleRels = New-Object System.Collections.Generic.List[string]
    # 注意：这里**不要**出现服务端发行版的关键字（本仓 ops-regression.mjs 会断言 backup-world.ps1
    # 不按发行版字样匹配 java；同一份源码扫描也会被这些字样误伤）。
    $samplePriority = @('level.dat', 'server.properties', 'usercache.json')
    foreach ($want in $samplePriority) {
        if ($sampleRels.Count -ge 3) { break }
        foreach ($f in $Files) {
            if ($f.Rel -eq $want -and -not $Replace.ContainsKey($f.Rel)) { $sampleRels.Add($f.Rel); break }
        }
    }
    if ($sampleRels.Count -eq 0) {
        foreach ($f in $Files) {
            if ($Replace.ContainsKey($f.Rel)) { continue }
            if ($f.Size -le 0 -or $f.Size -gt 8MB) { continue }
            $sampleRels.Add($f.Rel); break
        }
    }

    $sampleHashes = New-Object System.Collections.Generic.List[object]
    $replaceHashes = @{}

    $fs = [System.IO.File]::Open($ZipPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    $zip = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create)
    $written = 0
    $excluded = 0
    $reasons = @{}
    try {
        foreach ($f in $Files) {
            # 被快照替换的原始库（含 -wal/-shm）不直接入包
            $baseRel = $f.Rel
            $baseRel = $baseRel -replace '-wal$', ''
            $baseRel = $baseRel -replace '-shm$', ''
            $isReplaced = $Replace.ContainsKey($f.Rel)
            if (-not $isReplaced) { $isReplaced = $Replace.ContainsKey($baseRel) }
            if ($isReplaced) { $excluded++; $k = '活跃 SQLite 库原文件：改用 VACUUM INTO 快照入包（-wal 语义由快照消化）'; if (-not $reasons.ContainsKey($k)) { $reasons[$k] = 0 }; $reasons[$k]++; continue }

            $reason = Get-ExclusionReason $f.Rel
            if ($reason) {
                $excluded++
                if (-not $reasons.ContainsKey($reason)) { $reasons[$reason] = 0 }
                $reasons[$reason]++
                continue
            }
            # ★ 契约：条目名 = "<Leaf>/<rel>"（rel 见各 Target 的构造）。改这一行等于改包格式，
            #   必须同步 scripts/lib/zip_layout.ps1 与 restore-drill 的落位断言（R8 #3）。
            $entry = $zip.CreateEntry("$Leaf/$($f.Rel)", [System.IO.Compression.CompressionLevel]::Optimal)
            $entryStream = $entry.Open()
            $wantHash = $sampleRels.Contains($f.Rel)
            try {
                $in = [System.IO.File]::Open($f.FullName, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
                try {
                    if ($wantHash) {
                        # 同一次读：写进 zip + 算出 sha256（PERF-11：不再为哈希再读一遍）
                        $h = Copy-StreamHashed $in $entryStream
                        $sampleHashes.Add([ordered]@{ name = "$Leaf/$($f.Rel)"; bytes = [int64]$f.Size; sha256 = $h })
                    } else {
                        $in.CopyTo($entryStream)
                    }
                } finally { $in.Dispose() }
            } finally { $entryStream.Dispose() }
            $written++
            if ($written % 300 -eq 0) { Write-Info "… 已写入 $written 个条目" }
        }
        foreach ($rel in $Replace.Keys) {
            $src = $Replace[$rel]
            $entry = $zip.CreateEntry("$Leaf/$rel", [System.IO.Compression.CompressionLevel]::Optimal)
            $entryStream = $entry.Open()
            try {
                $in = [System.IO.File]::Open($src, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
                try {
                    # ★ PERF-11：快照（board.sqlite / database.db）的 sha256 在这一趟算出来，
                    #   不再走 New-SqliteSnapshot 里的 Get-FileSha256Shared（那是额外一次全量读）。
                    $replaceHashes[$rel] = Copy-StreamHashed $in $entryStream
                } finally { $in.Dispose() }
            } finally { $entryStream.Dispose() }
            $written++
        }
    } finally {
        try { $zip.Dispose() } catch { }
        try { $fs.Dispose() } catch { }
    }
    return [pscustomobject]@{
        FileCount        = $written
        ExcludedCount    = $excluded
        ExclusionReasons = $reasons
        SampleHashes     = $sampleHashes.ToArray()
        ReplaceHashes    = $replaceHashes
    }
}

function Get-ZipInventory {
    param([string]$ZipPath)
    Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
    $items = New-Object System.Collections.Generic.List[object]
    $zip = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        foreach ($e in $zip.Entries) {
            if ($e.FullName.EndsWith('/')) { continue }
            $items.Add([pscustomobject]@{ Name = $e.FullName; Size = [int64]$e.Length })
        }
    } finally { $zip.Dispose() }

    $total = [int64]0
    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($i in $items) { $total += $i.Size; $lines.Add("$($i.Name)`t$($i.Size)") }
    $arr = $lines.ToArray()
    [Array]::Sort($arr, [System.StringComparer]::Ordinal)
    return [pscustomobject]@{
        Entries                = $items.ToArray()
        FileCount              = $items.Count
        TotalUncompressedBytes = $total
        InventoryDigest        = (Get-TextSha256 (($arr -join "`n") + "`n"))
    }
}

function Get-EntryCounts {
    # 与 verify 完全一致的计数口径
    param([object[]]$Entries, [string]$Leaf)
    $levelDat = @($Entries | Where-Object { $_.Name -eq "$Leaf/level.dat" })
    $botDirs = @()
    if ($Leaf -eq 'bots') {
        $botDirs = @($Entries | ForEach-Object { ($_.Name -split '/')[1] } | Where-Object { $_ } | Sort-Object -Unique)
    }
    return [ordered]@{
        fileCount     = $Entries.Count
        regions       = @($Entries | Where-Object { $_.Name -like '*/region/*.mca' }).Count
        playerdata    = @($Entries | Where-Object { $_.Name -like '*/playerdata/*.dat' }).Count
        memoryJson    = @($Entries | Where-Object { $_.Name -like '*/memory.json' }).Count
        bots          = $botDirs.Count
        mcaTotal      = @($Entries | Where-Object { $_.Name -like '*.mca' }).Count
        levelDatBytes = $(if ($levelDat.Count -eq 1) { [int64]$levelDat[0].Size } else { [int64]0 })
    }
}

# ════════════════════════════════════════════════════════════════════
# 0) 前置：模式闸门（B1）
# ════════════════════════════════════════════════════════════════════
if (-not (Test-Path -LiteralPath (Join-Path $root 'data/server'))) {
    Write-Fail "找不到 server 目录（$root）"
    exit 1
}

$evidence = @(Get-WorldEvidence)
$openDbHandles = @(Get-OpenDbHandles)

if ($Mode -eq 'Hot' -and -not $Force) {
    Write-Fail '拒绝执行：Hot（在线）备份在运行期物理上不可能成功。'
    Write-Host '     运行期的 Paper 会独占 server\world\session.lock 并缓存 region\*.mca 的写句柄，' -ForegroundColor Yellow
    Write-Host '     压缩时必然抛 "The process cannot access the file ... because it is being used by another process"，' -ForegroundColor Yellow
    Write-Host '     结果只会是：没有 zip、没有 manifest、留下一个空目录（R4 审计 B1，已实测）。' -ForegroundColor Yellow
    Write-Host ''
    Write-Host '     正确做法（任选其一）：' -ForegroundColor Cyan
    Write-Host '       1) 关服后冷备（推荐）：scripts\stop-panel.ps1  →  再跑本脚本（默认 -Mode Cold）'
    Write-Host '       2) 确认接受风险后再试：本脚本 -Mode Hot -Force（仍很可能失败，但保证 save-on 会执行）'
    exit 3
}

if ($Mode -eq 'Cold' -and $evidence.Count -gt 0 -and $WaitLockSec -gt 0) {
    Write-Warn2 "世界里还有进程占着 session.lock/java，最多等 $WaitLockSec 秒再复查"
    $deadline = (Get-Date).AddSeconds($WaitLockSec)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 2
        $evidence = @(Get-WorldEvidence)
        if ($evidence.Count -eq 0) { break }
    }
    if ($evidence.Count -eq 0) { Write-Info '占用已释放，继续冷备' }
}

if ($Mode -eq 'Cold') {
    if ($evidence.Count -gt 0) {
        Write-Fail '拒绝执行：检测到 Minecraft 服务端还在运行（冷备无法保证一致，R4 审计 B1）。'
        foreach ($e in $evidence) { Write-Host "     · $e" -ForegroundColor Yellow }
        Write-Host ''
        Write-Host '     请先优雅关服，再重跑本脚本：' -ForegroundColor Cyan
        Write-Host '       powershell -ExecutionPolicy Bypass -File scripts\stop-panel.ps1'
        Write-Host '       （或双击 停止面板.bat；确认 java 进程已退出、session.lock 不再被独占）'
        Write-Host '     如果只是瞬时占用（例如另一个终端在跑单元测试）：加 -WaitLockSec 60 再试'
        Write-Host '     注意：任务板库被别的进程（mindserver/测试）开着不会拒绝 —— 一致性靠「VACUUM INTO 快照 + 复制期间零变更」证明。'
        Write-Host '     若确实要在运行期尝试：-Mode Hot -Force（预期失败，见脚本注释 B1）'
        if ($FromConfig) {
            # 计划任务不许为了备份去杀服务端：跳过 + 留痕，且把"连续跳过多少天"写出来
            $n = (Get-ConsecutiveSkipCount -Root $root) + 1
            Write-BackupAutoLog -Root $root -Level 'SKIP' -Message ("自动备份因服务端运行跳过（第 {0} 次连续跳过；不杀服务端，等服务端停服后由关服流程备份）" -f $n)
            Write-Host ("     已记录到 logs/backup-auto.log：因服务端运行跳过（第 {0} 次连续）" -f $n) -ForegroundColor Yellow
        }
        exit 2
    }
} else {
    Write-Warn2 'Hot 模式：仍在运行期强行备份 —— 预期会因文件独占失败，但 save-on 一定会补上（B5）。'
}

if ($openDbHandles.Count -gt 0) {
    Write-Warn2 ("有进程还开着任务板库（{0}）—— 不阻止备份：会用 VACUUM INTO 取一致快照，并比对复制期间零变更。" -f ($openDbHandles -join ', '))
}

# ════════════════════════════════════════════════════════════════════
# 1) 目标目录：先 .partial，成功后再原子 rename
# ════════════════════════════════════════════════════════════════════
if (-not (Test-Path -LiteralPath $OutDir)) { New-Item -ItemType Directory -Force -Path $OutDir | Out-Null }
$outFull = (Resolve-Path -LiteralPath $OutDir).Path
$partial = Join-Path $outFull $partialName
$final = Join-Path $outFull $finalName

if (Test-Path -LiteralPath $final) {
    Write-Fail "目标目录已存在：$final（请稍后重试，避免覆盖）"
    exit 1
}

# ── 磁盘剩余空间预检（★ OPS-06）───────────────────────────────────────
# 判据：上一次备份的体积 × 1.5（压缩率与增量都会让它波动，留 50% 余量）。
# 空间不足**不静默继续**：WARN + 记 backup-auto.log，因为失败的压缩会留下半成品，
# 而写满的目标盘会连带把 Minecraft 存档写坏（备份与存档同盘）。
$freeBytes = Get-FreeSpaceBytes $outFull
$prevBackupBytes = [int64]0
$prevBackupName = ''
try {
    $prevDir = @(Get-ChildItem -LiteralPath $outFull -Directory -Filter 'world-*' -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -notlike '*.partial' -and (Test-Path (Join-Path $_.FullName 'manifest.json')) } |
            Sort-Object LastWriteTime -Descending |
            Select-Object -First 1)
    if ($prevDir.Count -gt 0) {
        $prevBackupName = $prevDir[0].Name
        $prevBackupBytes = [int64](@(Get-ChildItem -LiteralPath $prevDir[0].FullName -Recurse -File -Force -ErrorAction SilentlyContinue) |
                Measure-Object -Property Length -Sum).Sum
    }
} catch { $prevBackupBytes = [int64]0 }

if ($freeBytes -ge 0) {
    Write-Info ("剩余空间：{0}（{1}）" -f (Format-Bytes $freeBytes), $outFull)
    if ($prevBackupBytes -gt 0) {
        $needBytes = [int64]($prevBackupBytes * 1.5)
        if ($freeBytes -lt $needBytes) {
            Write-Warn2 ("剩余空间可能不足：上一份备份 {0}（{1}），本次按 1.5 倍估算需要 {2}，实际只剩 {3}" -f `
                    $prevBackupName, (Format-Bytes $prevBackupBytes), (Format-Bytes $needBytes), (Format-Bytes $freeBytes))
            Write-Info '  继续执行，但压缩中途写满会留下 .partial（不会被当成备份）；建议先清理旧备份或换 -OutDir。'
            if ($FromConfig) {
                Write-BackupAutoLog -Root $root -Level 'WARN' -Message ("备份前剩余空间偏紧：需要约 {0}，只剩 {1}（上一份 {2}）" -f `
                        (Format-Bytes $needBytes), (Format-Bytes $freeBytes), $prevBackupName)
            }
        }
    }
} else {
    Write-Warn2 "读不到 $outFull 的剩余空间 —— 跳过空间预检（不阻止备份）"
}

Write-Step "备份目标：$final"
Write-Info "工作目录：$partialName（成功后原子改名）"

$snapDir = Join-Path ([System.IO.Path]::GetTempPath()) ("wbackup-snap-" + $stamp)
$rcon = $null
$savedOff = $false
$flushed = $false
# 每条一致性动作的应答原样留档：不再用"没抛异常"当成成功
$rconLog = [ordered]@{}
$manifestWritten = $false
# ★ P0：下面这些容器在 try **之前**初始化 —— catch 里要写"失败 manifest"（status=failed），
#   而失败可能发生在它们被填满之前。全部预先建好，失败路径就不会再抛第二个异常。
$targets = New-Object System.Collections.Generic.List[object]
$skipped = New-Object System.Collections.Generic.List[object]
$worldDims = New-Object System.Collections.Generic.List[object]
$gateFailures = New-Object System.Collections.Generic.List[string]
$exclusions = @{}
$requiredReady = $false
$failureManifestWritten = $false
$exitCode = 0

# RCON 实现见 scripts/lib/rcon.ps1（dot-source 在上面）

if ($Mode -eq 'Hot') {
    $propsPath = Join-Path $serverDir 'server.properties'
    if (Test-Path -LiteralPath $propsPath) {
        $kv = @{}
        foreach ($line in Get-Content -LiteralPath $propsPath) {
            if ($line -match '^\s*#' -or $line -notmatch '=') { continue }
            $i = $line.IndexOf('=')
            $kv[$line.Substring(0, $i).Trim()] = $line.Substring($i + 1).Trim()
        }
        if ($kv['enable-rcon'] -eq 'true' -and $kv['rcon.password']) {
            $port = 25575
            if ($kv['rcon.port']) { [void][int]::TryParse($kv['rcon.port'], [ref]$port) }
            $rcon = @{ Password = $kv['rcon.password']; Port = $port }
        }
    }
    if (-not $rcon) { Write-Warn2 'RCON 不可用（未启用/无口令）→ 无法 save-off/all，一致性无保证。' }
}

try {
    New-Item -ItemType Directory -Force -Path $partial | Out-Null
    New-Item -ItemType Directory -Force -Path $snapDir | Out-Null

    if ($Mode -eq 'Hot' -and $rcon) {
        Write-Step 'RCON：save-off + save-all flush'

        # ① save-off —— 只有应答 id 校验通过 + 正文确认"disabled"才算成功
        $r1 = Invoke-Rcon -Password $rcon.Password -Port $rcon.Port -Command 'save-off'
        $rconLog['saveOff'] = [ordered]@{ ok = [bool]$r1.ok; reply = [string]$r1.body; error = [string]$r1.error }
        if ($r1.ok -and ($r1.body -match 'disabl')) {
            $savedOff = $true
            Write-Info "save-off 生效：$($r1.body)"
        } else {
            $why = $(if ($r1.ok) { "应答不含 disabled（原文：$($r1.body)）" } else { $r1.error })
            Write-Warn2 "save-off 失败：$why → 不做 save-on（本来也没关），且一致性标记为 false。"
        }

        # ② save-all flush —— 成功=拿到应答；正文含 Saved 才算真的落盘
        $r2 = Invoke-Rcon -Password $rcon.Password -Port $rcon.Port -Command 'save-all flush'
        $rconLog['flush'] = [ordered]@{ ok = [bool]$r2.ok; reply = [string]$r2.body; error = [string]$r2.error }
        if ($r2.ok -and ($r2.body -match 'Saved|Saving')) {
            $flushed = $true
            Write-Info "save-all flush 生效：$($r2.body)"
        } else {
            $why = $(if ($r2.ok) { "应答不含 Saved（原文：$($r2.body)）" } else { $r2.error })
            Write-Warn2 "save-all flush 失败：$why → 一致性无保证（但 save-on 仍会执行）。"
        }
        Start-Sleep -Milliseconds 800
    }

    # ── 收集组件 ────────────────────────────────────────────────────
    # $targets / $skipped / $exclusions 在 try 之前就初始化（见上方），这里只做追加。

    # ── 世界三维度：路径一律经 repo_paths 解析（★ P0）───────────────────
    # 每个维度都留一条**可审计的记录**（解析到哪、进没进包、为什么没进），
    # 这份记录最后写进 manifest.worldDimensions —— 光在屏幕上说"目录不存在"是不够的。
    $worldDims = New-Object System.Collections.Generic.List[object]
    foreach ($spec in $worldDimSpecs) {
        $dimAbs = Get-RepoPath $spec.Logical -Root $root
        $dimRel = Get-RepoRel $dimAbs
        $dim = [ordered]@{
            name        = $spec.Leaf
            logicalName = $spec.Logical
            path        = $dimRel
            absolute    = $dimAbs
            required    = [bool]$spec.Required
            included    = $false
            fileCount   = 0
            reason      = $null
        }
        if (-not (Test-Path -LiteralPath $dimAbs)) {
            $dim.reason = "目录不存在：$dimRel（该维度从未生成）"
        } else {
            $dimFiles = @(Get-FileList $dimAbs)
            if ($dimFiles.Count -eq 0) {
                $dim.reason = "目录为空：$dimRel（没有任何可备份的文件）"
            } else {
                $dim.included = $true
                $dim.fileCount = $dimFiles.Count
                $targets.Add([pscustomobject]@{
                        Leaf = $spec.Leaf; Kind = 'world'; Source = $dimRel
                        SourceAbs = (Resolve-Path -LiteralPath $dimAbs).Path
                        Files = $dimFiles; Replace = @{}; DbTables = @{}
                        Databases = [ordered]@{}
                    })
            }
        }
        if (-not $dim.included) { $skipped.Add([ordered]@{ name = $spec.Leaf; reason = $dim.reason }) }
        $worldDims.Add($dim)
    }

    # ── 硬闸门：主世界必须真的进包（★ P0，本任务的核心）────────────────
    # 为什么是"硬"闸门：缺主世界的备份**没有任何恢复价值**（恢复出来是空服），
    # 而 11/19、11/20 两份备份恰恰就是这样 —— components=[bots,server-config]，
    # 三个世界全在 skipped 里，屏幕和日志却都写着"成功"。少备份可以，
    # **把"少备份"报告成"成功"不可以**。
    # 判据（全过才放行）：
    #   ① 主世界 world 解析到、非空、且含 level.dat（防止把同名空壳当成存档）；
    #   ② 磁盘上存在但解析为空的其它维度不许静默丢（不存在=从没生成，正常）。
    $gateFailures = New-Object System.Collections.Generic.List[string]
    $primaryDim = @($worldDims | Where-Object { $_.name -eq 'world' })[0]
    if (-not $primaryDim.included) {
        $gateFailures.Add("主世界未进包：$($primaryDim.path) —— $($primaryDim.reason)")
    } else {
        $primaryTarget = @($targets | Where-Object { $_.Leaf -eq 'world' })[0]
        $hasLevelDat = @($primaryTarget.Files | Where-Object { $_.Rel -eq 'level.dat' }).Count -gt 0
        if (-not $hasLevelDat) {
            $gateFailures.Add("主世界缺少 level.dat：$($primaryDim.absolute) 不像一份存档（拒绝把同名目录当成 world 打包）")
        }
    }
    # ★ 注意：这里必须直接遍历 List，不能写 @($worldDims) —— PowerShell 5.1 里
    #   `foreach ($x in @(<List[T]>))` 会抛 "Argument types do not match"（数组子表达式
    #   包住泛型 List 的枚举器，foreach 关键字吃不下）。实测过，别"顺手加个 @"。
    foreach ($d in $worldDims) {
        if ($d.required -or $d.included) { continue }
        if ($d.reason -and $d.reason.StartsWith('目录不存在')) { continue }   # 该维度确实从未生成
        $gateFailures.Add("维度 $($d.name) 存在却没进包：$($d.path) —— $($d.reason)")
    }
    if ($gateFailures.Count -gt 0) {
        Write-Fail ("闸门拒绝：世界组件未就绪（{0} 项）—— 不产出备份，保留策略也不会执行" -f $gateFailures.Count)
        foreach ($g in $gateFailures) { Write-Info "  · $g" }
        throw ("备份闸门拒绝：世界组件未就绪 —— " + ($gateFailures -join '；'))
    }
    $requiredReady = $true
    Write-Info ("世界维度：{0}" -f ((@($worldDims | ForEach-Object { "$($_.name)=$(if ($_.included) { "$($_.fileCount) 文件" } else { '未进包' })" })) -join '，'))

    # ── robots：单一真相 = mindcraft/bots（mindserver 的 cwd）─────────
    $botsDir = Join-Path $root 'mindcraft/bots'
    if (-not (Test-Path -LiteralPath $botsDir)) { throw "找不到 mindcraft/bots（唯一真相目录）—— 备份会丢掉任务板与全部机器人记忆" }

    # ★ R8 #6（2026-11-14）：多存档的任务板**不是**错误，是运行时的正常状态。
    #   判据在 scripts/lib/board_paths.ps1（照抄 world_store.js 的"当前世界优先"）：
    #     世界目录的 world-id.json → bots/_worlds/<id>/_board/board.sqlite；解不出就退到
    #     "磁盘上唯一一个"，再退到旧位置 bots/_board/board.sqlite。
    #   默认行为 = **全部世界的板都备份**（每个板各自 VACUUM INTO 取一致快照，
    #   绝不把两个存档的板混成一份）；要只备当前世界用 -OnlyCurrentWorld。
    #   历史上这里"多于一个就 throw"⇒ 用户保留第二个存档后每次备份 100% 失败。
    $sel = Resolve-BoardSelection -BotsDir $botsDir -Root $root
    if (-not $sel.Ok) { throw ("任务板库解析失败，备份会丢掉任务板，拒绝继续：" + $sel.Reason) }
    $boardsToBackup = @($sel.Boards)
    $scopeNote = '全部世界'
    if ($OnlyCurrentWorld) {
        if (-not $sel.Current) {
            throw ("-OnlyCurrentWorld：解不出当前世界（sidecar " + $sel.SidecarReason + "），拒绝猜一个板库备份")
        }
        $boardsToBackup = @($sel.Current)
        $scopeNote = '仅当前世界'
    }
    if ($sel.Count -gt 1) {
        Write-Info ("发现 {0} 个存档的板库（{1}）→ {2}：备份 {3} 个" -f `
                $sel.Count, (($sel.Boards | ForEach-Object { $_.Rel }) -join ', '), $scopeNote, $boardsToBackup.Count)
    }

    $botsFiles = @(Get-FileList $botsDir)
    $botsDbs = [ordered]@{}
    $boardReplace = @{}
    $boardIdx = 0
    foreach ($b in $boardsToBackup) {
        $boardIdx++
        # 文件名按下标区分（同一批里每个存档一份，互不覆盖）
        $boardSnap = Join-Path $snapDir ("board-{0}.sqlite" -f $boardIdx)
        $boardMeta = New-SqliteSnapshot -SrcDb $b.Abs -DestDb $boardSnap -Tables @('jobs', 'claims', 'shared')
        $boardKey = 'bots/' + $b.Rel          # 例：bots/_worlds/w-xxx/_board/board.sqlite
        $boardMeta['path'] = $boardKey
        $boardMeta['sourceDb'] = ('mindcraft/bots/' + $b.Rel)
        $boardMeta['walIncluded'] = $false
        if (-not $b.IsLegacy) { $boardMeta['worldId'] = $b.WorldId }
        $boardMeta['isCurrentWorld'] = [bool]($sel.Current -and $sel.Current.Rel -eq $b.Rel)
        $botsDbs[$boardKey] = $boardMeta
        # Replace 的键是"相对 mindcraft/bots 的 Rel"：写错键 ⇒ 快照换不进去（备份看着成功、内容却不一致）
        $boardReplace[$b.Rel] = $boardSnap
        Write-Info ("任务板快照{0}：{1} → user_version={2} jobs={3} claims={4} shared={5}（VACUUM INTO）" -f `
                $(if ($boardsToBackup.Count -gt 1) { " [$boardIdx/$($boardsToBackup.Count)]" } else { '' }), `
                $boardKey, $boardMeta.userVersion, $boardMeta.tables.jobs, $boardMeta.tables.claims, $boardMeta.tables.shared)
    }

    # 当前世界对应的那份板库路径（多存档时恢复/校验靠它，不靠猜）
    $boardCurrentRel = $null
    if ($sel.Current) {
        $cand = 'bots/' + $sel.Current.Rel
        if ($botsDbs.Contains($cand)) { $boardCurrentRel = $cand }
    }
    $targets.Add([pscustomobject]@{
            Leaf = 'bots'; Kind = 'bots'; Source = 'mindcraft/bots'
            SourceAbs = (Resolve-Path -LiteralPath $botsDir).Path
            Files = $botsFiles
            Replace = $boardReplace
            DbTables = @{}
            Databases = $botsDbs
            BoardCurrent = $boardCurrentRel
            BoardCurrentWorldId = $(if ($sel.Current -and -not $sel.Current.IsLegacy) { $sel.Current.WorldId } else { $null })
            BoardCount = $botsDbs.Count
        })


    # ── plugins：配置与数据库（排除 jar）────────────────────────────
    $pluginsDir = Join-Path $serverDir 'plugins'
    if (Test-Path -LiteralPath $pluginsDir) {
        $cpDb = Join-Path $pluginsDir 'CoreProtect/database.db'
        $replace = @{}
        $dbs = [ordered]@{}
        if (Test-Path -LiteralPath $cpDb) {
            $cpSnap = Join-Path $snapDir 'coreprotect.db'
            $cpMeta = New-SqliteSnapshot -SrcDb $cpDb -DestDb $cpSnap -Tables @()
            $cpMeta['path'] = 'plugins/CoreProtect/database.db'
            $cpMeta['sourceDb'] = "$serverRel/plugins/CoreProtect/database.db"
            $cpMeta['walIncluded'] = $false
            $replace['CoreProtect/database.db'] = $cpSnap
            $dbs['plugins/CoreProtect/database.db'] = $cpMeta
            Write-Info ("CoreProtect 快照：{0:N1} MB（VACUUM INTO）" -f ($cpMeta.bytes / 1MB))
        }
        $targets.Add([pscustomobject]@{
                Leaf = 'plugins'; Kind = 'plugins'; Source = "$serverRel/plugins"
                SourceAbs = (Resolve-Path -LiteralPath $pluginsDir).Path
                Files = @(Get-FileList $pluginsDir); Replace = $replace; DbTables = @{}
                Databases = $dbs
            })
    } else {
        $skipped.Add([ordered]@{ name = 'plugins'; reason = "目录不存在：$serverRel/plugins" })
    }

    # ── server-config：恢复出一台"能跑的服务器"必需的文件 ──────────
    $cfgFiles = New-Object System.Collections.Generic.List[object]
    $cfgExcluded = New-Object System.Collections.Generic.List[object]
    $cfgRedacted = New-Object System.Collections.Generic.List[object]
    $serverCfgNames = @('server.properties', 'eula.txt', 'ops.json', 'whitelist.json',
        'banned-ips.json', 'banned-players.json', 'usercache.json',
        'bukkit.yml', 'spigot.yml', 'commands.yml', 'help.yml', 'permissions.yml', 'version_history.json')
    foreach ($n in $serverCfgNames) {
        # 源：<repo>/data/server/<file>（经 repo_paths 解析）；包内：server-config/server/<file>（契约）
        $p = Join-Path $serverDir $n
        if (-not (Test-Path -LiteralPath $p)) { continue }
        # ★ R6 #9（2026-11-10）：`-ExcludeSecrets` 原来是**整份丢掉** server.properties。
        #   后果：备份恢复出来的是另一台服（enable-rcon/online-mode/white-list/view-distance
        #   全丢），而且 stop-panel 的优雅关服链依赖 RCON ⇒ 恢复后只能硬关。
        #   现在改为**脱敏入包**：保留全部非敏感行，只把 rcon.password 抹成空。
        #   演练侧本来就会自己注入端口与口令（restore-drill:353-354），所以抹空不影响演练。
        if ($ExcludeSecrets -and $n -eq 'server.properties') {
            $redacted = Join-Path $snapDir 'server.properties.redacted'
            $outLines = foreach ($l in @(Get-Content -LiteralPath $p -ErrorAction Stop)) {
                if ($l -match '^\s*rcon\.password\s*=') { 'rcon.password=' } else { $l }
            }
            Set-Content -LiteralPath $redacted -Value $outLines -Encoding ASCII
            $cfgFiles.Add((Get-FileEntry $redacted "$configPkgRoot/$n"))
            $cfgRedacted.Add([ordered]@{ path = "$configPkgRoot/$n"; field = 'rcon.password'; reason = '-ExcludeSecrets：口令抹空后入包（其余设置全保留，保证可复现）' })
            Write-Info 'server.properties：已脱敏入包（rcon.password 置空）'
            continue
        }
        $cfgFiles.Add((Get-FileEntry $p "$configPkgRoot/$n"))
    }
    # 源目录与包内前缀**分别**给出：仓库侧是 data/server/config 与 config/，
    # 包内仍必须叫 server/config/... 与 config/...（zip_layout 契约，恢复侧按它剥一层）。
    $cfgSources = @(
        [ordered]@{ Abs = (Join-Path $serverDir 'config'); Prefix = "$configPkgRoot/config" }
        [ordered]@{ Abs = (Join-Path $root 'config'); Prefix = 'config' }
    )
    foreach ($src in $cfgSources) {
        $p = $src.Abs
        if (-not (Test-Path -LiteralPath $p)) { continue }
        $pFull = (Resolve-Path -LiteralPath $p).Path.TrimEnd('\', '/')
        foreach ($f in @(Get-ChildItem -LiteralPath $pFull -Recurse -File -Force -ErrorAction Stop)) {
            $rel = $src.Prefix + '/' + $f.FullName.Substring($pFull.Length + 1).Replace('\', '/')
            $cfgFiles.Add((Get-FileEntry $f.FullName $rel))
        }
    }
    if ($cfgFiles.Count -gt 0) {
        $targets.Add([pscustomobject]@{
                # ★ 契约（R8 #3）：server-config 的 rel 是**包内路径**，不是仓库路径。
                #   上面 Get-FileEntry 传的是 "$configPkgRoot/<file>" / "$configPkgRoot/config/..." / "config/..."，
                #   于是包内条目是 server-config/server/server.properties、server-config/config/backup.json。
                #   ★ P0 提醒：11-16 目录整理后，仓库侧的真实位置是 data/server/... —— 包内前缀
                #   仍然必须叫 server/（恢复侧按它剥一层），所以这两者**故意**不同，别再"对齐"它们。
                #   恢复侧必须剥掉第一段 server-config 才能落回 <drill>/server 与 <drill>/config；
                #   不剥就落到 <drill>/server-config/...，而演练读的是 <drill>/server/server.properties ——
                #   读到的会是它自己合成的最小配置。写入侧保持不变（不为了好解压而改名），
                #   剥前缀的责任在恢复侧，兼容逻辑也只在那一处。
                Leaf = 'server-config'; Kind = 'config'; Source = "$serverRel/*.json|*.yml|*.properties + $serverRel/config + config"
                SourceAbs = $serverDir
                Files = $cfgFiles.ToArray(); Replace = @{}; DbTables = @{}
                Databases = [ordered]@{}
            })
    } else {
        $skipped.Add([ordered]@{ name = 'server-config'; reason = '没有找到任何服务端配置文件' })
    }

    # ── logs：只留最近 N 天 ─────────────────────────────────────────
    if ($LogDays -gt 0) {
        $logsDir = Join-Path $serverDir 'logs'
        if (Test-Path -LiteralPath $logsDir) {
            $cutoff = (Get-Date).AddDays(-$LogDays)
            $lf = @(Get-FileList $logsDir | Where-Object { $_.MTimeUtc -ge $cutoff.Ticks })
            if ($lf.Count -gt 0) {
                $targets.Add([pscustomobject]@{
                        Leaf = 'logs'; Kind = 'logs'; Source = "$serverRel/logs（最近 $LogDays 天）"
                        SourceAbs = (Resolve-Path -LiteralPath $logsDir).Path
                        Files = $lf; Replace = @{}; DbTables = @{}
                        Databases = [ordered]@{}
                    })
            } else {
                $skipped.Add([ordered]@{ name = 'logs'; reason = "最近 $LogDays 天没有日志" })
            }
        } else {
            $skipped.Add([ordered]@{ name = 'logs'; reason = "目录不存在：$serverRel/logs" })
        }
    }

    if ($targets.Count -eq 0) { throw '没找到任何要备份的目录/文件' }

    # ★ OPS-06：源体积 vs 剩余空间的**硬**判据。压缩包不会大于原始字节，而 region/*.mca
    #   的压缩率通常 50-70%；连原始字节的一半都放不下时没有任何成功可能 —— 与其压到一半
    #   写满磁盘（半成品 + 目标盘写满连带伤存档），不如现在就说清楚。
    if ($freeBytes -ge 0) {
        $rawBytes = [int64]0
        foreach ($t in $targets) { foreach ($f in $t.Files) { $rawBytes += [int64]$f.Size } }
        if ($rawBytes -gt 0 -and $freeBytes -lt [int64]($rawBytes * 0.5)) {
            throw ("剩余空间不足：源数据 {0}，按最乐观的 50% 压缩率也需要 {1}，实际只剩 {2} —— 先清理旧备份或换 -OutDir/加盘" -f `
                    (Format-Bytes $rawBytes), (Format-Bytes ([int64]($rawBytes * 0.5))), (Format-Bytes $freeBytes))
        }
    }

    # ── 压缩 + 自检 ────────────────────────────────────────────────
    $entries = New-Object System.Collections.Generic.List[object]

    foreach ($t in $targets) {
        Write-Step "压缩 $($t.Leaf) ← $($t.Source)"
        if ($t.Files.Count -eq 0) { throw "$($t.Source) 里一个文件都没有（空组件不值得备份）" }

        $preMap = Get-QuiescenceMap $t.Files

        $zipPath = Join-Path $partial "$($t.Leaf).zip"
        $zipStat = New-WorldZip -Leaf $t.Leaf -ZipPath $zipPath -Files $t.Files -Replace $t.Replace

        # ★ PERF-11：SQLite 快照的 sha256 是"写进 zip 那一趟"算出来的（不再单独读一遍），
        #   这里把它回填进 manifest 的 databases 元数据 —— verify 的 -Deep 模式仍然拿它逐字节比对。
        if ($zipStat.ReplaceHashes -and $zipStat.ReplaceHashes.Count -gt 0) {
            foreach ($rel in @($zipStat.ReplaceHashes.Keys)) {
                $fullKey = "$($t.Leaf)/$rel"
                if ($t.Databases -and $t.Databases.Contains($fullKey)) {
                    $t.Databases[$fullKey]['sha256'] = [string]$zipStat.ReplaceHashes[$rel]
                }
            }
        }

        # 复制期间零变更（快照与源目录必须同一时刻）
        $postMap = @{}
        foreach ($f in $t.Files) { $postMap[$f.Rel] = "$($f.Size)|$($f.MTimeUtc)" }
        if ($t.Kind -in @('world', 'bots', 'plugins', 'logs')) {
            $srcDir = $t.SourceAbs
            if ($t.Kind -eq 'logs') { $postMap = Get-QuiescenceMap (Get-FileList $srcDir | Where-Object { $_.MTimeUtc -ge ((Get-Date).AddDays(-$LogDays)).Ticks }) } elseif ($t.Kind -ne 'config') { $postMap = Get-QuiescenceMap (Get-FileList $srcDir) }
        }
        $changed = New-Object System.Collections.Generic.List[string]
        foreach ($k in $preMap.Keys) {
            if (-not $postMap.ContainsKey($k)) { $changed.Add("$k（复制期间被删除）") }
            elseif ($postMap[$k] -ne $preMap[$k]) { $changed.Add($k) }
        }
        foreach ($k in $postMap.Keys) { if (-not $preMap.ContainsKey($k)) { $changed.Add("$k（复制期间新增）") } }
        # 被快照替换的库文件本身会变（VACUUM 也在读它），不计入"源目录漂移"
        $changed = @($changed | Where-Object { $_ -notmatch 'board\.sqlite|database\.db' })
        if ($changed.Count -gt 0) {
            throw ("备份期间 $($t.Source) 仍在被写入（$($changed.Count) 个文件，例如 {0}）→ 快照不是同一时刻，拒绝出报告" -f $changed[0])
        }

        foreach ($k in $zipStat.ExclusionReasons.Keys) {
            if (-not $exclusions.ContainsKey($k)) { $exclusions[$k] = 0 }
            $exclusions[$k] += $zipStat.ExclusionReasons[$k]
        }

        $inv = Get-ZipInventory -ZipPath $zipPath
        $counts = Get-EntryCounts -Entries $inv.Entries -Leaf $t.Leaf

        # 应入包条目 = 源文件数 - 被排除数 + 快照替换新增的条目数
        $expectedCount = $t.Files.Count - $zipStat.ExcludedCount + $t.Replace.Count
        if ($inv.FileCount -ne $expectedCount) {
            throw "自检失败：$($t.Leaf) 应有 $expectedCount 个条目，zip 里只有 $($inv.FileCount)"
        }
        $byName = @{}
        foreach ($it in $inv.Entries) { $byName[$it.Name] = $it.Size }
        foreach ($f in $t.Files) {
            $relBase = ($f.Rel -replace '-wal$', '') -replace '-shm$', ''
            if ($t.Replace.ContainsKey($f.Rel) -or $t.Replace.ContainsKey($relBase)) { continue }
            if (Get-ExclusionReason $f.Rel) { continue }
            # ★ 写入侧的契约断言：每个应入包的文件，其在包内的名字**必须**是 "<Leaf>/<rel>"。
            #   R8 #3 之后这条断言是恢复侧剥离幅度的基准 —— 它保证 restore 那边"剥一层"永远够用。
            $entryName = "$($t.Leaf)/$($f.Rel)"
            if (-not $byName.ContainsKey($entryName)) { throw "自检失败：zip 缺少条目 $entryName" }
            if ($byName[$entryName] -ne $f.Size) { throw "自检失败：条目 $entryName 大小不符（源 $($f.Size)，包 $($byName[$entryName])）" }
        }
        foreach ($rel in $t.Replace.Keys) {
            if (-not $byName.ContainsKey("$($t.Leaf)/$rel")) { throw "自检失败：快照条目缺失 $($t.Leaf)/$rel" }
        }

        $zipItem = Get-Item -LiteralPath $zipPath
        $entry = [ordered]@{
            name                   = "$($t.Leaf).zip"
            kind                   = $t.Kind
            source                 = $t.Source
            sourceAbs              = $t.SourceAbs
            bytes                  = [int64]$zipItem.Length
            sha256                 = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash
            fileCount              = [int64]$inv.FileCount
            totalUncompressedBytes = [int64]$inv.TotalUncompressedBytes
            inventoryDigest        = $inv.InventoryDigest
            counts                 = $counts
            databases              = $t.Databases
            # ★ PERF-11：抽样哈希（默认校验只比这几条；-Deep 才做整包/逐条目全量）。
            #   这些值是"写 zip 那一趟"顺手算的，没有为它们多读一遍源文件。
            sampleHashes           = @($zipStat.SampleHashes)
            # ★ R8 #6：多存档时"当前世界那一份板库"是哪条路径。恢复/校验直接读它，
            #   不再靠猜（旧备份没有这个字段 ⇒ 回退到"唯一候选"逻辑，仍然可校验）。
            boardCurrent           = $(if ($t.PSObject.Properties['BoardCurrent']) { $t.BoardCurrent } else { $null })
            boardCurrentWorldId    = $(if ($t.PSObject.Properties['BoardCurrentWorldId']) { $t.BoardCurrentWorldId } else { $null })
        }
        $entries.Add($entry)

        Write-Info ("{0}.zip：{1:N1} MB，{2} 条目（排除 {3}），region={4} playerdata={5}" -f `
                $t.Leaf, ($zipItem.Length / 1MB), $inv.FileCount, $zipStat.ExcludedCount, $counts.regions, $counts.playerdata)
    }

    # ── 单一真相说明（双 bots 目录）────────────────────────────────
    $legacyBots = Join-Path $root 'bots'
    $legacyInfo = [ordered]@{ path = 'bots'; exists = (Test-Path -LiteralPath $legacyBots); note = '' }
    if ($legacyInfo.exists) {
        $legacyBoard = Join-Path $legacyBots '_board/board.sqlite'
        $legacyNote = '仓库根的 bots\ 是 11-02 之前的遗留目录，脚本不备份它'
        if (Test-Path -LiteralPath $legacyBoard) {
            $lq = Invoke-Sqlite -DbPath $legacyBoard -Mode 'ro' -Tables @('jobs', 'claims', 'shared')
            if ($lq) { $legacyNote += "；其 _board 已过期（user_version=$($lq.userVersion)，shared=$($lq.tables.shared) 行）" }
        }
        $legacyInfo.note = $legacyNote
    }

    # ── manifest（最后写；写完才允许 rename）────────────────────────
    $excludedList = New-Object System.Collections.Generic.List[object]
    foreach ($k in ($exclusions.Keys | Sort-Object)) {
        $excludedList.Add([ordered]@{ pattern = $k; files = $exclusions[$k] })
    }
    foreach ($ce in $cfgExcluded) { $excludedList.Add([ordered]@{ pattern = "$($ce.path)：$($ce.reason)"; files = 1 }) }

    $consistent = $false
    $note = ''
    if ($Mode -eq 'Cold') {
        $consistent = $true
        $note = '冷备：Minecraft 服务端已停止（java/session.lock 检测通过）；每个组件复制前后比对 (大小,mtime) 零变更；SQLite 用 VACUUM INTO 取一致快照'
    } else {
        # T22：save-off 与 save-all flush **分别**判成功，任一失败就如实标 false
        $consistent = ($savedOff -and $flushed)
        if ($consistent) {
            $note = 'save-off + save-all flush 均已确认应答（Hot 模式，仍有并发写入风险）'
        } else {
            $parts = @()
            if (-not $savedOff) { $parts += 'save-off 未成功' }
            if (-not $flushed) { $parts += 'save-all flush 未确认' }
            $note = ('一致性无保证：' + ($parts -join '；') + '（Hot 模式）')
        }
    }

    $manifest = [ordered]@{
        schemaVersion   = 3
        # ★ P0：status 字段让"这份备份到底是不是有效备份"有一个字符串答案（旧备份没有这个字段）
        status          = 'ok'
        createdAt       = (Get-Date).ToString('o')
        mode            = $Mode
        consistent      = $consistent
        note            = $note
        project         = $root
        partialName     = $partialName
        # ★ P0：服务端运行目录解析到哪（以前世界路径写死 server/，与真实布局 data/server 不符）
        serverRoot      = $serverDir
        components      = @($targets | ForEach-Object { $_.Leaf })
        # ★ P0：三维度各自解析到的**绝对路径** + 是否进包。verify 与恢复都靠它，而不是靠猜。
        worldDimensions = $worldDims.ToArray()
        worldGate       = [ordered]@{
            ok       = [bool]$requiredReady
            required = @($worldDimSpecs | Where-Object { $_.Required } | ForEach-Object { $_.Leaf })
            present  = @($worldDims | Where-Object { $_.included } | ForEach-Object { $_.name })
        }
        sourceQuiescent = $true
        openDbHandles   = @($openDbHandles)
        rcon            = $(if ($rconLog.Count -gt 0) { $rconLog } else { $null })
        botsSource      = [ordered]@{
            canonical = 'mindcraft/bots'
            absolute  = (Resolve-Path -LiteralPath $botsDir).Path
            why       = 'mindserver 以 -WorkingDirectory <repo>\mindcraft 启动（scripts/start-panel.ps1:245），bot_paths.js 的 botsRootOf() 默认 ./bots 因此解析到 mindcraft/bots'
            legacy    = $legacyInfo
            # ★ R8 #6：这份备份到底备了哪些存档的板库（多档并存时人/工具都要能对账）
            boards    = [ordered]@{
                count   = $botsDbs.Count
                current = $boardCurrentRel
                all     = @($botsDbs.Keys)
            }
        }
        # ★ R6 #46：插件 jar 按约定不进备份（53MB 可重下），但**清单必须留**，
        #   否则恢复者不知道原来装了哪几个插件、什么版本 —— "恢复可重现"就不成立。
        pluginJars      = @(Get-ChildItem (Join-Path $serverDir 'plugins') -Filter '*.jar' -File -ErrorAction SilentlyContinue |
            Sort-Object Name |
            ForEach-Object { [ordered]@{ name = $_.Name; bytes = $_.Length; sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash } })
        containsSecrets = (-not $ExcludeSecrets)
        # ★ R6 #7-②：manifest 要能回答"这份备份为什么带/不带口令"
        secretsPolicy   = [ordered]@{
            excludeSecrets = [bool]$ExcludeSecrets
            source         = $secretsSource
            configPath     = $backupCfg.configPath
            configFromFile = [bool]$backupCfg.fromFile
        }
        redacted        = $cfgRedacted.ToArray()
        secretNote      = $(if ($ExcludeSecrets) { 'server-config.zip 内含 server/server.properties，但 rcon.password 已抹空（其余设置完整保留）；恢复后按 manifest.redacted 填回口令即可' } else { 'server-config.zip 内含 server/server.properties（含 rcon.password）：备份目录等同敏感数据，请勿外传/入库' })
        skipped         = $skipped.ToArray()
        excluded        = $excludedList.ToArray()
        entries         = $entries.ToArray()
    }

    $json = $manifest | ConvertTo-Json -Depth 10
    [System.IO.File]::WriteAllText((Join-Path $partial 'manifest.json'), $json, (New-Object System.Text.UTF8Encoding($false)))
    $manifestWritten = $true

    Rename-Item -LiteralPath $partial -NewName $finalName -ErrorAction Stop

    Write-Step "完成：$final"
    Write-Info "组件：$(($targets | ForEach-Object { $_.Leaf }) -join ', ')"
    Write-Info "一致性：$(if ($consistent) { '已保证（' + $Mode + '）' } else { '无保证（见 WARN）' })"
    if (-not $ExcludeSecrets) {
        Write-Warn2 '备份内含 server\server.properties（RCON 口令）—— 备份目录属敏感数据，别外传、别提交进 git。'
        Write-Info '        下次想脱敏：去掉 -IncludeSecrets（默认按 config/backup.json 的 excludeSecrets=true 抹空口令）。'
    }
    Write-Info "核验：powershell -File scripts\verify-world-backup.ps1 -BackupDir `"$final`""
    if ($FromConfig) {
        Write-BackupAutoLog -Root $root -Level 'OK' -Message ("自动备份成功：{0}（{1:N0} MB，keep={2}）" -f `
                (Split-Path -Leaf $final), ((Get-ChildItem $final -File | Measure-Object Length -Sum).Sum / 1MB), $Keep)
    }
    $exitCode = 0
} catch {
    # 先抓住错误文本：下面还要用它写失败 manifest（嵌套 try/catch 会让 $_ 指向新错误）
    $failMessage = [string]$_.Exception.Message
    Write-Fail "备份失败：$failMessage"
    if ($_.ScriptStackTrace) { Write-Info "位置：$($_.ScriptStackTrace)" }
    # ★ P0：失败也要在磁盘上留一份 **status=failed 的 manifest**。
    #   为什么：屏幕红字会滚走、计划任务的日志会轮转；而"这次到底备没备上世界"必须可回查。
    #   该目录名仍以 .partial 结尾 ⇒ verify 第一条断言就判半成品，永远不会被当成有效备份；
    #   保留策略也只认含 manifest 且非 .partial 的目录，不会把它算进 keep。
    if (-not $manifestWritten -and (Test-Path -LiteralPath $partial)) {
        try {
            $failManifest = [ordered]@{
                schemaVersion   = 3
                status          = 'failed'
                createdAt       = (Get-Date).ToString('o')
                mode            = $Mode
                consistent      = $false
                note            = '失败：本次没有产出备份（目录名以 .partial 结尾，verify 会判为半成品）'
                project         = $root
                partialName     = $partialName
                serverRoot      = $serverDir
                failure         = [ordered]@{
                    message = $failMessage
                    gate    = $gateFailures.ToArray()
                }
                components      = @($targets | ForEach-Object { $_.Leaf })
                worldDimensions = $worldDims.ToArray()
                skipped         = $skipped.ToArray()
            }
            $failJson = $failManifest | ConvertTo-Json -Depth 10
            [System.IO.File]::WriteAllText((Join-Path $partial 'manifest.json'), $failJson, (New-Object System.Text.UTF8Encoding($false)))
            $failureManifestWritten = $true
            Write-Info "已写入失败 manifest：$(Join-Path $partialName 'manifest.json')（status=failed）"
        } catch {
            Write-Warn2 "失败 manifest 也写不进去：$($_.Exception.Message)"
        }
    }
    if ($FromConfig) {
        Write-BackupAutoLog -Root $root -Level 'ERROR' -Message "自动备份失败：$failMessage"
    }
    $exitCode = 1
} finally {
    if ($savedOff -and $rcon) {
        Write-Step '恢复自动写盘（save-on）'
        $r3 = Invoke-Rcon -Password $rcon.Password -Port $rcon.Port -Command 'save-on'
        $rconLog['saveOn'] = [ordered]@{ ok = [bool]$r3.ok; reply = [string]$r3.body; error = [string]$r3.error }
        if ($r3.ok) { Write-Info "save-on 生效：$($r3.body)" }
        if (-not $r3.ok) {
            Write-Fail 'save-on 没成功！服务器自动写盘可能仍处于关闭状态 —— 请立刻手动执行 RCON save-on 或重启服务端。'
            $exitCode = 1
        }
    }
    Remove-Item $snapDir -Recurse -Force -ErrorAction SilentlyContinue
    Remove-SqlHelper

    if ($exitCode -ne 0) {
        if (Test-Path -LiteralPath $partial) {
            if ($failureManifestWritten) {
                # 失败 manifest 是**证据**，不是垃圾：留着，并说清它是什么（.partial ⇒ verify 判半成品）
                Write-Warn2 "已保留失败记录：$partial（含 status=failed 的 manifest.json；目录名以 .partial 结尾，不会被当成备份）"
                Write-Info '  排查完可整目录删除；保留策略不统计、也不清理它。'
            } elseif (-not $manifestWritten -and -not $KeepPartial) {
                Remove-Item -LiteralPath $partial -Recurse -Force -ErrorAction SilentlyContinue
                Write-Info "已清理半成品目录（$partialName）—— 失败不会留下会被误认为备份的目录"
            } else {
                Write-Warn2 "保留半成品目录供排查：$partial（不含有效 manifest，不会被当成备份；确认后请手动删除）"
            }
        }
    }
}

if ($exitCode -ne 0) { exit $exitCode }

# ── 保留策略（只清理本脚本产出的目录：必须含 manifest.json）──────────
# ★ OPS-05：$Keep 现在恒 >= 1（config 侧与参数侧都拒绝 0），所以这段总是会执行。
#   ★ OPS-06（2026-11-15）：以前是
#       Write-Info "清理旧备份：..."  然后 Remove-Item ... -ErrorAction SilentlyContinue
#   —— 删除失败被静默吞掉，日志却照样打印"清理旧备份"，于是"保留策略看起来生效了"
#   而 backups/ 只增不减，唯一的判据（屏幕上那行字）还是错的。现在：
#     · 去掉 SilentlyContinue，逐条 try/catch；
#     · 删除后**回读校验**（Test-Path），仍然存在 ⇒ 计入失败；
#     · 有任何一条失败 ⇒ 记 ERROR 到 backup-auto.log 并且**退出码非 0**（不假装成功）。
$pruneFailed = 0
$pruneDone = 0
# ★ P0：保留策略**必须**排在"全部必需组件就绪 + manifest 已写成功"之后。
#   理由：prune 会真删旧备份目录。如果这次备份其实没产出来（闸门拒绝/压缩失败），
#   却顺手删掉旧的 —— 用户就同时失去了旧备份和新备份，而屏幕上还写着"清理了 N 份"。
#   三个条件缺一不可（$exitCode 已经保证失败在上一行 exit 走掉，这两条是二次保险）。
if ($Keep -gt 0 -and $exitCode -eq 0 -and $manifestWritten -and $requiredReady) {
    $olds = @(Get-ChildItem $outFull -Directory -Filter 'world-*' |
            Where-Object { $_.Name -notlike '*.partial' -and (Test-Path (Join-Path $_.FullName 'manifest.json')) } |
            Sort-Object LastWriteTime -Descending |
            Select-Object -Skip $Keep)
    foreach ($d in $olds) {
        $err = $null
        try {
            Remove-Item -LiteralPath $d.FullName -Recurse -Force -ErrorAction Stop
        } catch {
            $err = $_.Exception.Message
        }
        # 回读校验：不管 Remove-Item 报没报错，都以"它还在不在"为准
        if (Test-Path -LiteralPath $d.FullName) {
            $pruneFailed++
            $why = $(if ($err) { $err } else { 'Remove-Item 没有报错，但目录仍然存在' })
            Write-Warn2 "清理旧备份失败：$($d.Name) —— $why"
            Write-Info '  （常见原因：文件被占用/只读/被安全软件锁定；目录会继续占空间）'
        } else {
            $pruneDone++
            Write-Info "清理旧备份：$($d.Name)"
        }
    }
    if ($olds.Count -gt 0) {
        Write-Info ("保留策略：keep={0}，清理成功 {1} 份、失败 {2} 份" -f $Keep, $pruneDone, $pruneFailed)
    }
    if ($pruneFailed -gt 0) {
        Write-Fail ("保留策略未完全生效：{0} 份旧备份删不掉（backups/ 会继续增长到磁盘满）" -f $pruneFailed)
        if ($FromConfig) {
            Write-BackupAutoLog -Root $root -Level 'ERROR' -Message ("保留策略失败：{0} 份旧备份删除后仍然存在（keep={1}）—— backups/ 会继续增长" -f $pruneFailed, $Keep)
        }
        exit 1
    }
}

exit 0

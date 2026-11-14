#Requires -Version 5.1
<#
.SYNOPSIS
    compose 运行时烟测（第七轮 #4）：用 docker compose **真起容器**，验证
    「关键请求可用」+「重启后状态仍在」。

.DESCRIPTION
    为什么需要它：
      `scripts/release.ps1 -SkipDocker` 能证明「产物与清单自洽」，`docker run` 那条路能证明
      「镜像里的 /console 是 200」。但生产实际跑的是 **compose**（多挂载、env、端口），而
      compose 特有的两类故障只有真起容器才看得见：
        ① 挂载写错 ⇒ 容器能起、面板能开，**但数据落在容器可写层**；
        ② 缺 MINDSERVER_TOKEN / MIND_SERVER_HOST ⇒ 容器起来但**永远连不上**。
      第 ① 类的症状是「重启后板/队伍看起来被清空」—— 这正是历史上最贵的一类假修复。
      所以本脚本的断言不是"容器在跑"，而是：
        · 带 token 的 GET /console 必须 200（不带 token 必须 401，证明门确实是开着的）；
        · 宿主机挂载点上必须真的出现 world_id sidecar（`server/world/world-id.json`）；
        · 任务板库（`mindcraft/bots/_worlds/<id>/_board/board.sqlite`）的行数指纹；
        · `compose restart` 之后，上面两样**一字节/一行都不能变**。

    退出码是本脚本最重要的输出：
        0 = 通过（真起了容器、200、重启后状态一致）
        1 = 失败（前置齐全，但某条断言没过；消息里给可照做的修法）
        2 = **未验证（SKIP）** —— 本机没有 docker / 缺 compose 文件 / 前置检查不过 / 端口被占。
            2 是**专用**的"未验证"码，任何调用方都不得把它读成通过：失败就是失败，
            没测就是没测，两者必须能区分。

    数据边界（诚实交代）：
      · 容器用的是**真实**的 `server/world`（compose 里 `../server/world:/app/world`）与真实的
        `mindcraft/bots`。本脚本**只读**这两处（计数/取哈希），不写任何任务数据；
        若 `server/world/world-id.json` 此时还不存在，第一次 `up` 会新建一档 —— 这是与生产
        部署完全一致的首次启动行为，脚本会把这件事打印出来，而不是偷偷发生。
      · 清理只针对**自己的 compose project**（`-ProjectName`，默认随机）；`down` 不会删除
        宿主侧的存档/板库（它们是 bind mount，不是 volume）。

.PARAMETER DockerExe
    docker 命令前缀。默认 'docker'。本机 docker 在 WSL 里时（本仓 2026-11-14 真机验证过的写法）：
        -DockerExe 'wsl -e sudo -E docker' -ProbeExe 'wsl -e curl'
    ★ 为什么必须带 -E：compose 文件里 `MINDSERVER_TOKEN: "${MINDSERVER_TOKEN:?…}"` 要的是
      **docker CLI 进程自己的环境变量**。这条链有三道墙，缺一道就必然 `up` 失败：
        ① PowerShell 里 `$env:MINDSERVER_TOKEN = <临时 token>`（本脚本 [2/8] 之前做）；
        ② wsl.exe 只把 **WSLENV 里点名**的变量转发进发行版（本脚本自动帮你加 `MINDSERVER_TOKEN/u`）；
        ③ `sudo` 默认 env_reset 会把变量清空 ⇒ 必须 `-E`（已实测：不带 -E 时 `docker compose
           config` 直接报 "请先设置 MINDSERVER_TOKEN"，带了就正常插值）。
      compose 前的 `build`/`config` 子命令同样需要它，所以 `-E` 要挂在前缀上，不是只给 `up`。
    （与 scripts/release.ps1 的 -DockerExe 同义；compose 文件路径会自动翻成 /mnt/<drive>/…）

.PARAMETER ProbeExe
    发 HTTP 探测的命令，默认 'curl'。必须与 docker "同侧"（见上）。

.PARAMETER ProjectName
    compose project 名。默认 `mindcraft-smoke-<8位随机>`，保证与任何在跑的项目隔离，
    并让"只清自己的 project"在命令层面成立。

.PARAMETER ReadyTimeoutSec
    等 `/console` 返回 200 的上限（秒），默认 180。首次 `up --build` 要装镜像依赖，慢属正常。

.PARAMETER KeepOnFailure
    失败时保留容器与 project 便于排查（默认总是清理）。保留时会打印清理命令。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/compose-smoke.ps1
    本机有 docker：真起容器验证；本机没有 docker：打印 [SKIP] 未验证 并 exit 2。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/compose-smoke.ps1 `
        -DockerExe 'wsl -e sudo -E docker' -ProbeExe 'wsl -e curl'
    本机 docker 只在 WSL 里（Ubuntu-24.04 + docker 29.1.3 + compose v2 2.40.3）时的真机跑法。
    前置：WSL 里装 compose v2 插件 —— `wsl -e sudo -n apt-get install -y docker-compose-v2`；
           `wsl -e sudo -n docker compose version` 必须是 2.x（本机实测 2.40.3+ds1-0ubuntu1~24.04.1）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/compose-smoke.ps1 -KeepOnFailure
    失败时保留现场。

.NOTES
    只读 + 起/停自己的容器：不改仓库文件、不写任务数据、不动别人的 compose project。
#>
[CmdletBinding()]
param(
    [string]$DockerExe = 'docker',
    [string]$ProbeExe = 'curl',
    [string]$ProjectName = '',
    [int]$ReadyTimeoutSec = 180,
    [switch]$KeepOnFailure
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# ──────────────────────────────────────────────────────────────
# 路径（与 compile-release 一致的布局假设，全部由本脚本自证存在）
# ──────────────────────────────────────────────────────────────
$RepoRoot    = Split-Path -Parent $PSScriptRoot
$MindDir     = Join-Path $RepoRoot 'mindcraft'
$ComposeFile = Join-Path $MindDir 'docker-compose.yml'
$Preflight   = Join-Path $PSScriptRoot 'docker-preflight.ps1'
$WorldDir    = Join-Path $RepoRoot 'server/world'          # compose: ../server/world:/app/world
$BotsDir     = Join-Path $MindDir 'bots'                   # compose: ./bots:/app/bots
$ConsolePort = 8080                                        # compose 里写死 127.0.0.1:8080:8080

# ──────────────────────────────────────────────────────────────
# 输出 / 退出
# ──────────────────────────────────────────────────────────────
$script:StepNo = 0
function Write-Phase {
    param([string]$Message)
    $script:StepNo++
    Write-Host ''
    Write-Host ('-' * 78) -ForegroundColor DarkGray
    Write-Host ('[{0}/{1}] {2}' -f $script:StepNo, 8, $Message) -ForegroundColor Cyan
    Write-Host ('-' * 78) -ForegroundColor DarkGray
}
# 清理步固定显示 [8/8]：失败路径上 StepNo 只走到出错那一步，但清理永远是最后一步，
# 用 Write-Phase 会让"清理"顶着 [4/8] 这种编号出来，读日志的人会以为还有步骤没跑。
function Write-PhaseFixed {
    param([int]$No, [string]$Message)
    Write-Host ''
    Write-Host ('-' * 78) -ForegroundColor DarkGray
    Write-Host ('[{0}/{1}] {2}' -f $No, 8, $Message) -ForegroundColor Cyan
    Write-Host ('-' * 78) -ForegroundColor DarkGray
}
function Write-Ok2   { param([string]$Message) Write-Host ('  PASS  ' + $Message) -ForegroundColor Green }
function Write-Warn2 { param([string]$Message) Write-Host ('  WARN  ' + $Message) -ForegroundColor Yellow }
function Write-Info2 { param([string]$Message) Write-Host ('  INFO  ' + $Message) -ForegroundColor Gray }

function Stop-Smoke {
    param([string]$Message, [string]$Fix = '')
    Write-Host ''
    Write-Host ('  FAIL  ' + $Message) -ForegroundColor Red
    if ($Fix) { Write-Host ('        修法：' + $Fix) -ForegroundColor Yellow }
    Write-Host ''
    exit 1
}

# 2 = 未验证。绝不能与"通过"共用退出码。
function Write-Skip {
    param([string]$Reason, [string]$Fix = '')
    Write-Host ''
    Write-Host ('[SKIP] 未验证：' + $Reason) -ForegroundColor Yellow
    if ($Fix) { Write-Host ('        修法：' + $Fix) -ForegroundColor Yellow }
    Write-Host '        提醒：SKIP **不是通过**。容器内 /console 与"重启后数据仍在"这两件事本次没有任何证据。' -ForegroundColor DarkGray
    Write-Host ''
    exit 2
}

# ──────────────────────────────────────────────────────────────
# 命令执行（照 release.ps1 的 Invoke-Tool 口径：成败只看退出码）
# ──────────────────────────────────────────────────────────────
function Split-CommandPrefix {
    param([string]$Prefix)
    $parts = @($Prefix -split '\s+' | Where-Object { $_ -ne '' })
    if ($parts.Count -eq 0) { Stop-Smoke '命令前缀为空（-DockerExe / -ProbeExe）' }
    return $parts
}

function Invoke-Capture {
    param(
        [string[]]$Command,
        [string[]]$Arguments,
        [string]$WorkDir = '',
        [switch]$Echo
    )
    $exe = $Command[0]
    $pre = @()
    if ($Command.Count -gt 1) { $pre = $Command[1..($Command.Count - 1)] }
    $all = @($pre) + @($Arguments)

    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    $saved = $null
    try {
        if ($WorkDir) { $saved = Get-Location; Set-Location -LiteralPath $WorkDir }
        $out = & $exe @all 2>&1
        $code = $LASTEXITCODE
    }
    catch {
        $out = @("$($_.Exception.Message)")
        $code = 127
    }
    finally {
        if ($saved) { Set-Location -LiteralPath $saved }
        $ErrorActionPreference = $prevEap
    }
    $lines = @($out | ForEach-Object { "$_" })
    if ($Echo) { foreach ($l in $lines) { Write-Host ('  | ' + $l) -ForegroundColor DarkGray } }
    return [pscustomobject]@{
        Code = $code
        Lines = $lines
        Text = ($lines -join "`n")
    }
}

# Windows 路径 → WSL 路径（docker 在 WSL 里时，compose -f 必须给 /mnt/...）
function Convert-ToWslPath {
    param([string]$WinPath)
    $p = $WinPath -replace '\\', '/'
    if ($p -match '^([A-Za-z]):(.*)$') { return ('/mnt/' + $Matches[1].ToLowerInvariant() + $Matches[2]) }
    return $p
}

function New-Token {
    $bytes = New-Object byte[] 24
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    return (($bytes | ForEach-Object { $_.ToString('x2') }) -join '')
}

# ★ 真机坑（2026-11-14 实测）：构建上下文里若存在**谁都读不出来**的凭据文件，
#   buildkit 的 `load build context` 会以
#       failed to xattr /mnt/e/.../mindcraft/tmp/<某次演练>/.mindserver-token: permission denied
#   失败 —— 而这句话要等**整个上下文发完**才出现（本机：711 秒），读日志的人只会看到
#   "构建失败"，很难把原因对到"某个 tmp 目录里的 token 文件"上。
#   成因链：mindserver 写 token 时会把该文件的 DACL 清空（deny all，F-RT-003 的减少暴露窗口），
#   进程被强杀 ⇒ 文件留在 mindcraft/tmp/ 里 ⇒ 下一次 compose build 直接死在这上面。
#   （本机已复现：`icacls <file> /reset` 恢复正常继承后，同一份上下文即可构建。）
#   这里只查"凭据形状"的文件名 —— 这类文件才会被 ACL 硬化；对全部 10 万文件做可读性探测太贵。
function Get-UnreadableCredentialFile {
    param([string]$Root)
    $bad = New-Object System.Collections.Generic.List[string]
    $cands = @(Get-ChildItem -LiteralPath $Root -Recurse -File -Force -ErrorAction SilentlyContinue |
            Where-Object {
                $_.FullName -notmatch '[\\/]node_modules[\\/]' -and
                ($_.Name -eq 'keys.json' -or $_.Name -eq '.env' -or $_.Name -like '.env.*' -or
                    $_.Name -like '*.token' -or $_.Name -like '.mindserver-token*')
            })
    foreach ($f in $cands) {
        try {
            $fs = [System.IO.File]::Open($f.FullName, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
            $fs.Dispose()
        }
        catch { $bad.Add($f.FullName) }
    }
    return $bad
}

# 只取 HTTP 状态码（跟随重定向），与 release.ps1 的 Get-HttpProbe 同口径
function Get-HttpCode {
    param([string]$Url)
    $cmd = Split-CommandPrefix $ProbeExe
    $exe = $cmd[0]
    $pre = @()
    if ($cmd.Count -gt 1) { $pre = $cmd[1..($cmd.Count - 1)] }
    $r = Invoke-Capture -Command @($exe) -Arguments (@($pre) + @('-s', '-L', '-o', '/dev/null', '-w', '%{http_code}', $Url))
    $codeText = $r.Text.Trim()
    if ($codeText -match '(\d{3})\s*$') { return [int]$Matches[1] }
    return 0
}

# 端口是否已有人监听（不起进程、不需要管理员）
function Test-PortBusy {
    param([int]$Port)
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        if (-not $iar.AsyncWaitHandle.WaitOne(800)) { return $false }
        $client.EndConnect($iar)
        return $true
    }
    catch { return $false }
    finally { try { $client.Close() } catch { } }
}

# ──────────────────────────────────────────────────────────────
# 状态：world_id sidecar（宿主可见 = 挂载真的生效）+ 任务板库指纹
# ──────────────────────────────────────────────────────────────
function Get-WorldState {
    $sidecar = Join-Path $WorldDir 'world-id.json'
    $state = [pscustomobject]@{ File = $sidecar; Exists = $false; Id = $null; Sha = $null; Valid = $false }
    if (-not (Test-Path -LiteralPath $sidecar)) { return $state }
    $state.Exists = $true
    $state.Sha = (Get-FileHash -LiteralPath $sidecar -Algorithm SHA256).Hash.ToLowerInvariant()
    try {
        $obj = Get-Content -LiteralPath $sidecar -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($obj -and $obj.id) { $state.Id = [string]$obj.id; $state.Valid = $true }
    }
    catch { $state.Valid = $false }
    return $state
}

function Get-BoardState {
    param([string]$WorldId)
    $state = [pscustomobject]@{ Db = $null; Exists = $false; Fingerprint = $null; Error = $null }
    if (-not $WorldId) { return $state }
    $state.Db = Join-Path $BotsDir ('_worlds' + [System.IO.Path]::DirectorySeparatorChar + $WorldId + [System.IO.Path]::DirectorySeparatorChar + '_board' + [System.IO.Path]::DirectorySeparatorChar + 'board.sqlite')
    if (-not (Test-Path -LiteralPath $state.Db)) { return $state }
    $state.Exists = $true

    # 计数交给 node 做：node:sqlite 是内置模块（Node 22.5+），不需要给烟测引任何依赖。
    $r = Invoke-Capture -Command @('node') -Arguments @($script:BoardHelper, $state.Db)
    if ($r.Code -ne 0 -and ($r.Text -match 'experimental') ) {
        # Node 22 早期版本要显式开关；Node 24 起不需要。
        $r = Invoke-Capture -Command @('node') -Arguments @(@('--experimental-sqlite') + @($script:BoardHelper, $state.Db))
    }
    if ($r.Code -ne 0) {
        $state.Error = $r.Text.Trim()
        return $state
    }
    $state.Fingerprint = $r.Text.Trim()
    return $state
}

function Format-BoardState {
    param($Board)
    if (-not $Board) { return '(无 world_id，未取)' }
    if (-not $Board.Exists) { return '(板库不存在：本次没有任何任务数据)' }
    if ($Board.Error) { return ('(读取失败：' + $Board.Error + ')') }
    return $Board.Fingerprint
}

# ──────────────────────────────────────────────────────────────
# 等 /console 200
# ──────────────────────────────────────────────────────────────
function Wait-ConsoleReady {
    param([string]$Url, [int]$TimeoutSec)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $last = 0
    $i = 0
    while ((Get-Date) -lt $deadline) {
        $i++
        Start-Sleep -Seconds 2
        $last = Get-HttpCode -Url $Url
        if ($last -eq 200) { return 200 }
        Write-Host ('  ... 第 {0} 次探测 /console：HTTP {1}' -f $i, $last) -ForegroundColor DarkGray
    }
    return $last
}

# ──────────────────────────────────────────────────────────────
# 头部信息
# ──────────────────────────────────────────────────────────────
if (-not $ProjectName) { $ProjectName = 'mindcraft-smoke-' + ([guid]::NewGuid().ToString('N').Substring(0, 8)) }

Write-Host ''
Write-Host 'compose 运行时烟测（第七轮 #4：固定发布组合）' -ForegroundColor White
Write-Host ('  仓库根      : ' + $RepoRoot)
Write-Host ('  compose 文件: ' + $ComposeFile)
Write-Host ('  project     : ' + $ProjectName + '（独立 project；结束时只 down 它自己）')
Write-Host ('  docker      : ' + $DockerExe)
Write-Host ('  探测命令    : ' + $ProbeExe)
Write-Host ('  宿主端口    : 127.0.0.1:' + $ConsolePort + '（compose 里固定映射，不能改）')

# ──────────────────────────────────────────────────────────────
# [1/8] 前置检查 —— 任何一条不满足都是 SKIP（未验证），不是 FAIL
# ──────────────────────────────────────────────────────────────
Write-Phase '前置检查：compose 文件 / docker / preflight / 端口'

if (-not (Test-Path -LiteralPath $ComposeFile)) {
    Write-Skip ('找不到 compose 文件：' + $ComposeFile) '确认 mindcraft/ 已 clone 到位（scripts/clone-all.ps1）。'
}
Write-Info2 ('compose 文件存在：' + (Split-Path -Leaf $ComposeFile))

$dockerCmd = Split-CommandPrefix $DockerExe
$dv = Invoke-Capture -Command $dockerCmd -Arguments @('--version')
if ($dv.Code -ne 0) {
    Write-Skip ('docker 不可用（`' + $DockerExe + ' --version` 退出码 ' + $dv.Code + '）') '装 Docker Desktop/Engine；docker 在 WSL 里时用 -DockerExe "wsl -e sudo -E docker" -ProbeExe "wsl -e curl"（-E 不能省：compose 的 MINDSERVER_TOKEN 插值靠它活下来）。'
}
Write-Info2 ('docker: ' + $dv.Text.Trim())

# compose 子命令：优先 v2（docker compose），退回 v1（docker-compose）
$composeCmd = @()
$cv = Invoke-Capture -Command $dockerCmd -Arguments @('compose', 'version')
if ($cv.Code -eq 0) {
    $composeCmd = @($dockerCmd) + @('compose')
    Write-Info2 ('compose: ' + ($cv.Text -split "`n")[0].Trim())
}
else {
    $cv1 = Invoke-Capture -Command @('docker-compose') -Arguments @('version')
    if ($cv1.Code -eq 0) {
        $composeCmd = @('docker-compose')
        Write-Warn2 ('只有 compose v1：' + $cv1.Text.Trim() + '（建议升级到 v2，`docker compose` 是官方路线）')
    }
    else {
        Write-Skip 'docker compose / docker-compose 都不可用' '装 compose v2 插件：Docker Desktop 自带；纯 WSL/Ubuntu 里执行 `wsl -e sudo -n apt-get install -y docker-compose-v2`（本机 2026-11-14 实测装到 2.40.3+ds1-0ubuntu1~24.04.1），然后 `wsl -e sudo -n docker compose version` 自证。'
    }
}

if (-not (Test-Path -LiteralPath $Preflight)) {
    Write-Skip ('找不到前置检查脚本：' + $Preflight) 'scripts/docker-preflight.ps1 应与本脚本同目录。'
}
$hostExe = if ($PSVersionTable.PSEdition -eq 'Core') { 'pwsh' } else { 'powershell' }
$pf = Invoke-Capture -Command @($hostExe) -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $Preflight) -WorkDir $RepoRoot
foreach ($l in $pf.Lines) { Write-Host ('  | ' + $l) -ForegroundColor DarkGray }
if ($pf.Code -ne 0) {
    Write-Skip ('docker-preflight.ps1 退出码 ' + $pf.Code + '（上面列出缺什么）') '按它打印的修法补齐 mindcraft/keys.json、settings.js、web-dist/MANIFEST.json 等，再重跑本脚本。'
}
Write-Info2 'docker-preflight.ps1 通过（bind-mount 的宿主侧文件都在）'

if (Test-PortBusy -Port $ConsolePort) {
    Write-Skip ('宿主 127.0.0.1:' + $ConsolePort + ' 已被占用（很可能是正在运行的网页面板）') '先关掉面板（powershell -NoProfile -ExecutionPolicy Bypass -File scripts/stop-panel.ps1）再跑烟测；compose 的宿主端口是写死的，本脚本不会替你杀进程。'
}
Write-Info2 ('宿主 127.0.0.1:' + $ConsolePort + ' 空闲')

# 构建上下文里读不出来的凭据文件会让 buildkit 在**发完上下文之后**才报
# `failed to xattr …: permission denied`（本机实测要 12 分钟）。在这里先花几秒查掉。
$stuckFiles = @(Get-UnreadableCredentialFile -Root $MindDir)
if ($stuckFiles.Count -gt 0) {
    Write-Skip ('构建上下文里有 ' + $stuckFiles.Count + ' 个读不出来的凭据文件（buildkit 会以 failed to xattr 失败）：' + "`n        " + ($stuckFiles -join "`n        ")) '这些文件多半是某次演练/面板被强杀后留下的 token（DACL 被清空 = 谁都读不出来）。修法：icacls "<上面那个文件>" /reset（恢复继承，非破坏）；确认是废弃物再删。'
}
Write-Info2 '构建上下文里没有读不出来的凭据文件（tmp/ 下被强杀留下的 deny-all token 会被这一步拦下）'

# 系统临时文件：板计数用的 node 助手（等价于 release.ps1 里写临时 .mjs 的做法）
$script:BoardHelper = Join-Path ([System.IO.Path]::GetTempPath()) ('mc-board-count-' + [guid]::NewGuid().ToString('N') + '.mjs')
$boardHelperSrc = @'
// compose 烟测用：只读打开任务板库，输出各表的行数指纹。
// 用 node:sqlite（内置，无第三方依赖）；readOnly 保证不会因为"探测"而写库。
import { DatabaseSync } from 'node:sqlite'
const dbPath = process.argv[2]
if (!dbPath) { console.error('用法: node <helper> <board.sqlite>'); process.exit(2) }
const db = new DatabaseSync(dbPath, { readOnly: true })
const hasTable = (name) => db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?").get(name).n > 0
const countOf = (name) => (hasTable(name) ? db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n : null)
const out = {
  jobs: countOf('jobs'),
  team: countOf('team'),
  team_member: countOf('team_member'),
  claims: countOf('claims'),
  shared: countOf('shared'),
}
db.close()
const parts = []
for (const k of Object.keys(out)) parts.push(`${k}=${out[k] === null ? 'n/a' : out[k]}`)
process.stdout.write(parts.join(' '))
'@
Set-Content -LiteralPath $script:BoardHelper -Value $boardHelperSrc -Encoding UTF8

# ──────────────────────────────────────────────────────────────
# 主流程（finally 里只清理自己的 project）
# ──────────────────────────────────────────────────────────────
$token = New-Token
$baseUrl = 'http://127.0.0.1:' + $ConsolePort
$consoleUrl = $baseUrl + '/console?token=' + $token

# docker 在 WSL 里时，-f 必须给 /mnt/... 形式
$composeArgPath = $ComposeFile
if ($dockerCmd[0] -eq 'wsl') { $composeArgPath = Convert-ToWslPath $ComposeFile }

$prevToken = $env:MINDSERVER_TOKEN
$env:MINDSERVER_TOKEN = $token

# ★ 真机坑（2026-11-14 实测）：docker 在 WSL 里时，token 要跨三道墙才到得了 `docker compose`
#   的插值上下文 —— PowerShell 进程环境 → wsl.exe（**只转发 WSLENV 点名的变量**）→ sudo（`-E`）。
#   第 ① 道由下面两行补（不这么做时，`wsl -e sudo -E docker compose config` 里拿不到 token，
#   compose 的 `:?` 会立刻报"请先设置 MINDSERVER_TOKEN"，而人看到的却是"我明明设了"）。
$prevWslEnv = $env:WSLENV
if ($dockerCmd[0] -eq 'wsl') {
    $wslEnvParts = @($env:WSLENV -split ':' | Where-Object { $_ -ne '' })
    $alreadyNamed = @($wslEnvParts | Where-Object { ($_ -split '/')[0] -eq 'MINDSERVER_TOKEN' })
    if ($alreadyNamed.Count -eq 0) { $wslEnvParts += 'MINDSERVER_TOKEN/u' }
    $env:WSLENV = ($wslEnvParts -join ':')
}

$started = $false
$failed = $false
$keep = $false

try {
    # ──────────────────────────────────────────────────────────
    # [2/8] 起容器（独立 project + 临时 token）
    # ──────────────────────────────────────────────────────────
    Write-Phase ('起容器：' + (($composeCmd + @('-p', $ProjectName, '-f', $composeArgPath, 'up', '-d', '--build')) -join ' '))
    # ★ 先用 `compose config` 花 1 秒验证"token 真的到得了 compose 的插值上下文"。
    #   不做这一步时，代价是：--build 跑完 5~15 分钟（npm ci + 原生模块）才在 up 阶段报一句
    #   "请先设置 MINDSERVER_TOKEN"，而且报错点看起来与真实原因（sudo 清了环境变量）无关。
    #   这一条是**前置检查**：不满足就是"未验证"（exit 2），不是断言失败（exit 1）。
    $cfg = Invoke-Capture -Command $composeCmd -Arguments @('-p', $ProjectName, '-f', $composeArgPath, 'config') -WorkDir $MindDir
    if ($cfg.Code -ne 0) {
        Write-Skip ('compose config 解析失败（退出码 ' + $cfg.Code + '）—— 多半是 MINDSERVER_TOKEN 没到得了 docker 进程' + "`n" + ($cfg.Text.Trim())) 'docker 在 WSL 里且经 sudo 调用时，前缀必须带 -E：-DockerExe "wsl -e sudo -E docker"（sudo 默认 env_reset 会清空 MINDSERVER_TOKEN）。'
    }
    if ($cfg.Text -notmatch [regex]::Escape($token)) {
        Write-Skip 'MINDSERVER_TOKEN 没有出现在 compose 插值结果里（token 真的传到了 shell，但没传到 docker 进程）' '同上：给 -DockerExe 前缀加 -E；若你自定义了前缀，确认它不吞掉环境变量（例如 `sudo -n docker` 一定吞）。'
    }
    Write-Info2 'compose config 插值通过：MINDSERVER_TOKEN 已进入容器环境（不是只在宿主 shell 里）'

    $up = Invoke-Capture -Command $composeCmd -Arguments @('-p', $ProjectName, '-f', $composeArgPath, 'up', '-d', '--build') -WorkDir $MindDir -Echo
    if ($up.Code -ne 0) {
        $failed = $true
        Write-Host '  --- compose logs（末 60 行）---' -ForegroundColor Yellow
        Invoke-Capture -Command $composeCmd -Arguments @('-p', $ProjectName, '-f', $composeArgPath, 'logs', '--tail', '60') -WorkDir $MindDir -Echo | Out-Null
        # 这一类失败在日志末尾只有一行 `failed to xattr <path>: permission denied`，
        # 与"构建上下文里有读不出来的文件"之间的关系不直观 —— 直接点名并给修法。
        if ($up.Text -match 'failed to xattr\s+(\S+?):') {
            $badPath = $Matches[1]
            Stop-Smoke ('compose build 读不了构建上下文里的文件：' + $badPath) ('这是 DACL 被清空的凭据文件（多为某次演练被强杀后留下的 token），不是 Dockerfile/产物的问题。修法（非破坏）：在 Windows 上对同一文件执行 icacls "<该文件的 E:\ 路径>" /reset —— 上面的路径是 WSL 形式，/mnt/e/… 对应 E:\…；随后重跑本脚本。')
        }
        Stop-Smoke ('docker compose up 失败（退出码 ' + $up.Code + '）') '看上面日志：build 失败多为缺 web-dist（先跑 scripts/release.ps1 -SkipDocker）；端口/挂载报错见 compose 文件里的注释。'
    }
    $started = $true
    Write-Ok2 ('容器已起（project ' + $ProjectName + '，宿主 127.0.0.1:' + $ConsolePort + '）')

    # ──────────────────────────────────────────────────────────
    # [3/8] 关键请求可用：带 token 200 / 不带 token 401
    # ──────────────────────────────────────────────────────────
    Write-Phase '关键请求可用：GET /console（带 token 必须 200，不带 token 必须 401）'

    $code = Wait-ConsoleReady -Url $consoleUrl -TimeoutSec $ReadyTimeoutSec
    if ($code -ne 200) {
        $failed = $true
        Write-Host '  --- 容器日志（末 60 行）---' -ForegroundColor Yellow
        Invoke-Capture -Command $composeCmd -Arguments @('-p', $ProjectName, '-f', $composeArgPath, 'logs', '--tail', '60') -WorkDir $MindDir -Echo | Out-Null
        Stop-Smoke (('/console 在 {0} 秒内没有返回 200（最后一次 HTTP {1}）' -f $ReadyTimeoutSec, $code)) '日志若报"未找到控制台 UI" ⇒ 镜像缺 web-dist，先 scripts/release.ps1 -SkipDocker；若报 token ⇒ 检查 MINDSERVER_TOKEN 是否传进容器（本脚本会临时设置）。'
    }
    Write-Ok2 ('GET /console?token=<临时 token> → 200（已跟随 301 到 /console/）')

    $noToken = Get-HttpCode -Url ($baseUrl + '/console')
    if ($noToken -ne 401) {
        $failed = $true
        Stop-Smoke ('不带 token 的 GET /console 返回 ' + $noToken + '（期望 401）') 'HTTP 门没生效：容器里的 mindserver 版本不对（回到锁里的子仓提交），或镜像复用了旧层 —— 用 --no-cache 重建。'
    }
    Write-Ok2 'GET /console（不带 token）→ 401（HTTP 门确实开着，不是"谁都能进"）'

    # ──────────────────────────────────────────────────────────
    # [4/8] 记录重启前状态（宿主侧读 = 挂载真的生效）
    # ──────────────────────────────────────────────────────────
    Write-Phase '记录重启前状态：world_id sidecar + 任务板计数（全部从宿主机读）'

    # sidecar 可能由本次首启创建 —— 给一小段等待，而不是立刻判死
    $before = Get-WorldState
    $waited = 0
    while (-not $before.Exists -and $waited -lt 60) {
        Start-Sleep -Seconds 2
        $waited += 2
        $before = Get-WorldState
    }
    if (-not $before.Exists) {
        $failed = $true
        Stop-Smoke ('宿主机上看不到 world_id sidecar：' + $before.File) '说明 `../server/world:/app/world` 这条挂载没生效（或 MC_WORLD_DIR 被改）。检查 docker-compose.yml 的 volumes；这条挂载丢了，重启容器就会换 world_id，板/队伍"看起来被清空"。'
    }
    if (-not $before.Valid) {
        $failed = $true
        Stop-Smoke ('world_id sidecar 存在但读不出合法 id：' + $before.File) '人工修这个文件（不要删：删了会生成新 id，_worlds/<旧 id> 下的队伍/账本会被静默孤立）。'
    }
    if ($waited -gt 0) { Write-Info2 ('sidecar 由本次首启创建（等了 ' + $waited + ' 秒）：这是首次启动的正常行为，已如实记录。') }
    Write-Ok2 ('world_id = ' + $before.Id + '（sidecar ' + $before.File + '，sha256 ' + $before.Sha.Substring(0, 12) + '…）')

    $boardBefore = Get-BoardState -WorldId $before.Id
    Write-Info2 ('板库: ' + (Format-BoardState -Board $boardBefore))
    if ($boardBefore.Error) {
        $failed = $true
        Stop-Smoke ('任务板库存在但读不出来（' + $boardBefore.Db + '）') '宿主机 node 需要 ≥22.5（node:sqlite）；若库被另一个进程独占，先停面板再重跑。原始报错见上。'
    }
    if (-not $boardBefore.Exists) {
        Write-Warn2 '任务板库这次还不存在 —— 下面的"板计数不变"只能证明"没被创建"，不能证明"写入留存"。'
        Write-Warn2 '  要覆盖写入留存：先在面板里建一条任务（或用 e2e.ps1 造数据），再重跑本烟测。'
    }

    # ──────────────────────────────────────────────────────────
    # [5/8] 重启
    # ──────────────────────────────────────────────────────────
    Write-Phase ('重启容器：' + (($composeCmd + @('-p', $ProjectName, '-f', $composeArgPath, 'restart')) -join ' '))
    $rs = Invoke-Capture -Command $composeCmd -Arguments @('-p', $ProjectName, '-f', $composeArgPath, 'restart') -WorkDir $MindDir -Echo
    if ($rs.Code -ne 0) {
        $failed = $true
        Stop-Smoke ('docker compose restart 失败（退出码 ' + $rs.Code + '）') '看上面输出；容器可能已经退出，`docker compose ps -a` 看状态。'
    }
    Write-Ok2 'restart 完成'

    # ──────────────────────────────────────────────────────────
    # [6/8] 重启后仍 200
    # ──────────────────────────────────────────────────────────
    Write-Phase '重启后再次探测：/console 必须仍然 200'
    $code2 = Wait-ConsoleReady -Url $consoleUrl -TimeoutSec $ReadyTimeoutSec
    if ($code2 -ne 200) {
        $failed = $true
        Write-Host '  --- 容器日志（末 60 行）---' -ForegroundColor Yellow
        Invoke-Capture -Command $composeCmd -Arguments @('-p', $ProjectName, '-f', $composeArgPath, 'logs', '--tail', '60') -WorkDir $MindDir -Echo | Out-Null
        Stop-Smoke (('重启后 /console 在 {0} 秒内没有回到 200（最后一次 HTTP {1}）' -f $ReadyTimeoutSec, $code2)) '重启即挂 ⇒ 启动期依赖了容器可写层里的东西（token/存档/产物）。看日志首行报错，并确认 volumes 一项没少。'
    }
    Write-Ok2 '重启后 GET /console?token=<同一 token> → 200'

    # ──────────────────────────────────────────────────────────
    # [7/8] 断言：状态没变
    # ──────────────────────────────────────────────────────────
    Write-Phase '断言：重启后 world_id 与任务板计数不变（这就是"状态仍在"）'

    $after = Get-WorldState
    if (-not $after.Exists) {
        $failed = $true
        Stop-Smoke '重启后 sidecar 消失了：' + $after.File '说明它写在容器可写层而不是挂载目录（compose 的 ../server/world 挂载丢了/写错），重建即丢。'
    }
    if ($after.Id -ne $before.Id) {
        $failed = $true
        Stop-Smoke ('world_id 变了：' + $before.Id + ' → ' + $after.Id) '这正是"板/队伍看起来被清空"的根因。检查 ../server/world:/app/world 与 MC_WORLD_DIR；旧数据在 _worlds/<旧 id> 下，仍在，但面板读的是新 id。'
    }
    if ($after.Sha -ne $before.Sha) {
        $failed = $true
        Stop-Smoke ('world_id 文件内容变了（sha256 ' + $before.Sha.Substring(0, 12) + '… → ' + $after.Sha.Substring(0, 12) + '…）') 'sidecar 不该被重写；确认没有别的进程（另一份面板/容器）在争抢同一存档目录。'
    }
    Write-Ok2 ('world_id 未变：' + $after.Id + '（sidecar 字节未变）')

    $boardAfter = Get-BoardState -WorldId $after.Id
    if ($boardAfter.Error) {
        $failed = $true
        Stop-Smoke ('重启后任务板库读不出来：' + $boardAfter.Db) '同上：先停面板再跑，或确认 node ≥22.5。'
    }
    if ($boardAfter.Exists -ne $boardBefore.Exists) {
        $failed = $true
        Stop-Smoke ('任务板库的存在状态变了（重启前 ' + $boardBefore.Exists + ' → 重启后 ' + $boardAfter.Exists + '）') '板库落在容器可写层了：检查 ./bots:/app/bots 挂载。'
    }
    if ($boardBefore.Exists -and ($boardAfter.Fingerprint -ne $boardBefore.Fingerprint)) {
        $failed = $true
        Stop-Smoke ('任务板计数变了：' + $boardBefore.Fingerprint + ' → ' + $boardAfter.Fingerprint) '重启把板数据清掉了/换了库。检查 ./bots:/app/bots 挂载与 world_id 是否一致。'
    }
    if ($boardBefore.Exists) {
        Write-Ok2 ('任务板计数未变：' + $boardAfter.Fingerprint)
    }
    else {
        Write-Warn2 '任务板库本次不存在：只能断言"重启前也没有"，未证明写入留存（见上面 WARN）。'
    }
}
finally {
    # ──────────────────────────────────────────────────────────
    # [8/8] 清理：只清自己的 project
    # ──────────────────────────────────────────────────────────
    $keep = ($KeepOnFailure -and $failed)
    # ★ 清理**无条件**执行：up 可能只起了半个容器/网络，断言失败也可能留下现场；
    #   不清理就是给下一个人埋雷。$keep 只决定"保留现场还是拆干净"，不决定"要不要清"。
    Write-PhaseFixed -No 8 -Message ('清理：只拆自己的 project ' + $ProjectName)
    if ($keep) {
        Write-Warn2 ('-KeepOnFailure：保留容器与 project 便于排查。手动清理：' + (($composeCmd + @('-p', $ProjectName, '-f', $composeArgPath, 'down', '--remove-orphans')) -join ' '))
    }
    else {
        $down = Invoke-Capture -Command $composeCmd -Arguments @('-p', $ProjectName, '-f', $composeArgPath, 'down', '--remove-orphans', '--rmi', 'local') -WorkDir $MindDir -Echo
        if ($down.Code -eq 0) {
            Write-Ok2 ('已清理 project ' + $ProjectName + '（容器/网络/本项目构建的镜像）')
        }
        else {
            Write-Warn2 ('清理未完全成功（退出码 ' + $down.Code + '）：手动执行 ' + (($composeCmd + @('-p', $ProjectName, '-f', $composeArgPath, 'down', '--remove-orphans', '--rmi', 'local')) -join ' '))
        }
    }
    Write-Info2 '宿主侧的存档与任务板数据不是 volume，down 不会删它们（这正是要验证的持久化）。'
    if (Test-Path -LiteralPath $script:BoardHelper) { Remove-Item -LiteralPath $script:BoardHelper -Force -ErrorAction SilentlyContinue }
    if ($null -eq $prevToken) { Remove-Item Env:\MINDSERVER_TOKEN -ErrorAction SilentlyContinue }
    else { $env:MINDSERVER_TOKEN = $prevToken }
    # WSLENV 也要还原：本脚本只是借它转发一次临时 token，不该给调用方留下副作用。
    if ($null -eq $prevWslEnv) { Remove-Item Env:\WSLENV -ErrorAction SilentlyContinue }
    else { $env:WSLENV = $prevWslEnv }
}

Write-Host ''
Write-Host ('compose 烟测通过：project ' + $ProjectName + ' 的 /console 可用，且 restart 前后 world_id 与板计数一致。') -ForegroundColor Green
Write-Host '提醒：这条证据只覆盖"本机 compose 起得来 + 挂载真的持久化"；镜像分发/多机部署不在它的射程内。' -ForegroundColor DarkGray
exit 0

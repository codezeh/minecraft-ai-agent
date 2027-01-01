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

    数据边界（OPS-01 修复后的口径 —— 这一条是本脚本最要紧的诚实交代）：
      · 容器**不再挂生产目录**。修前它直接 `-f docker-compose.yml` 起容器，容器里的
        mindserver 对 `../server/world`（唯一生产存档）与 `./bots`（生产 board.sqlite）有**写**
        权限，脚本只在 restart 前后比对 world_id/计数 —— 那是「写坏了才发现」，属事后检测。
      · 现在固定用 `-f docker-compose.yml -f docker-compose.smoke.yml` 两份一起起容器，
        覆盖文件把那两个 bind mount 换成 `mindcraft/tmp/smoke-<SmokeId>/{world,bots}` 一次性
        副本（脚本创建、脚本在 finally 里删除）。生产目录**根本不进容器**，容器怎么折腾都碰不到；
        副作用是首次启动会在**副本**里生成 world-id.json（脚本会打印，不偷偷发生）。
      · 这不是靠"文件里写对了"保证的：启动前有一道**硬门禁** —— 用 `docker compose config`
        解析出的**实际挂载表**断言 /app/world 与 /app/bots 各恰好一条、源是 tmp 副本、
        且**不得**是生产路径（`server/world` / `mindcraft/bots`）。不满足 ⇒ 退出码 1，不起容器。
        若覆盖文件缺失或被人改回生产路径，同样退出码 1 —— **绝不回退到生产**。
      · 清理只针对**自己的 compose project**（`-ProjectName`，默认随机）与**自己的副本目录**；
        `down` 不会删除宿主侧的存档/板库（它们是 bind mount，不是 volume），
        本脚本也从不写它们。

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

.PARAMETER SmokeId
    一次性副本标识（默认随机 8 位小写十六进制）。它同时决定两件事，二者必须一致：
        · 副本目录 `mindcraft/tmp/smoke-<SmokeId>/{world,bots}`（脚本创建、脚本删除）；
        · compose 覆盖文件里 `${SMOKE_ID}` 的插值（本脚本设置该环境变量，docker 在 WSL 里时
          还会替你加进 WSLENV 并依赖 `sudo -E` 转发 —— 与 MINDSERVER_TOKEN 同一套机制）。
    只有「要复现/排查上一次留下的副本」时才需要手动指定；平时不要指定，随机更安全。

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
    ★ OPS-13（2026-11-15）：**不往磁盘写任何可执行内容** —— 任务板计数用
      `node --input-type=module -e <源>` 在内存里跑（修前会写 %TEMP%\mc-board-count-*.mjs
      再执行它）。所以本脚本在 %TEMP% 下不留残留、也没有"清理遗漏"这类状态。
#>
[CmdletBinding()]
param(
    [string]$DockerExe = 'docker',
    [string]$ProbeExe = 'curl',
    [string]$ProjectName = '',
    [string]$SmokeId = '',
    [int]$ReadyTimeoutSec = 180,
    # ★ t6（2026-11-20）：compose 的 project-directory（docker 那一侧看得懂的形态）。
    #   默认空 = 保持原行为（按 compose 文件所在目录推断），所以不传时行为与以前完全一致。
    #   需要时用：docker 在 WSL 里、而 Windows 路径对 WSL 侧的 docker 不可见 / 想显式钉住
    #   构建上下文所在目录。Windows 形态（E:\…）会被自动翻成 /mnt/e/…（与 -f 同一套转换）。
    [string]$DockerContextPath = '',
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
# ★ OPS-01：烟测专用覆盖文件。**必须**与基础文件一起用；缺了它本脚本宁可失败也不回退生产。
$ComposeSmokeFile = Join-Path $MindDir 'docker-compose.smoke.yml'
$Preflight   = Join-Path $PSScriptRoot 'docker-preflight.ps1'

# ★ OPS-01：**生产**挂载源 —— 只用于硬门禁比对，绝不挂进容器、绝不写入。
$ProdWorldDir = Join-Path $RepoRoot 'data/server/world'         # 基础文件： ../server/world:/app/world
$ProdBotsDir  = Join-Path $MindDir 'bots'                  # 基础文件： ./bots:/app/bots

# ★ OPS-01：烟测**实际**使用的挂载源 = 一次性副本（脚本创建、脚本清理）。
if (-not $SmokeId) { $SmokeId = [guid]::NewGuid().ToString('N').Substring(0, 8).ToLowerInvariant() }
if ($SmokeId -notmatch '^[a-z0-9][a-z0-9-]{0,31}$') {
    Write-Host ('-SmokeId 只能是 1~32 位小写字母/数字/连字符：' + $SmokeId) -ForegroundColor Red
    exit 1
}
$SmokeRoot  = Join-Path (Join-Path $MindDir 'tmp') ('smoke-' + $SmokeId)
$WorldDir   = Join-Path $SmokeRoot 'world'                  # 覆盖文件： ./tmp/smoke-<id>/world:/app/world
$BotsDir    = Join-Path $SmokeRoot 'bots'                   # 覆盖文件： ./tmp/smoke-<id>/bots:/app/bots
$ConsolePort = 8091
if ($env:MINDSERVER_PORT) {
    if (-not [int]::TryParse($env:MINDSERVER_PORT, [ref]$ConsolePort) -or $ConsolePort -lt 1 -or $ConsolePort -gt 65535) {
        throw 'MINDSERVER_PORT must be an integer between 1 and 65535.'
    }
}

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

# ★ OPS-01：compose 调用的公共前缀 —— **永远是两份文件**（基础 + 烟测覆盖）。
#   把所有调用点收在这里，就不可能出现"某个子命令忘了带覆盖文件"而单独用生产挂载
#   （那是最坏的一种：config 看着是副本、up 却是生产）。
function Get-ComposeArgs {
    param([string[]]$Rest)
    return (@('-p', $ProjectName) + $composeProjectDirArgs + $composeFileArgs + @($Rest))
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
# OPS-01 硬门禁：容器看到的挂载表里，/app/world 与 /app/bots 必须指向一次性副本
#
# 为什么要有它：光在覆盖文件里写对路径只是"声明"，真正决定容器挂什么的是 compose 合并后的
# 结果（volumes 按容器内 target 合并）。所以这里读**解析结果**而不是读文件：
#   · /app/world 与 /app/bots 各必须**恰好一条**（多了/少了都说明合并不是按预期发生的，
#     例如 compose 版本把 volumes 当"追加"处理 ⇒ 一条生产、一条副本，谁生效看运气）；
#   · 那条的 type 必须是 bind、源必须落在 tmp/smoke-<id>/ 下；
#   · 源**不得**是生产路径（server/world 或 mindcraft/bots）。
# 任何一条不满足 ⇒ 调用方 Stop-Smoke（退出码 1），**在起容器之前**。
# ──────────────────────────────────────────────────────────────
function Convert-ToMountKey {
    param([string]$Path)
    if (-not $Path) { return '' }
    $p = ($Path -replace '\\', '/').TrimEnd('/')
    # WSL 形式（/mnt/e/…）与 Windows 形式（E:/…）归一成同一个 key，便于逐字比较
    $p = $p -replace '^/mnt/([A-Za-z])/', '$1:/'
    return $p.ToLowerInvariant()
}

# 烟测副本/生产路径的四个 key（门禁里反复用，算一次）
function Get-MountKeys {
    return [pscustomobject]@{
        SmokeWorld = (Convert-ToMountKey $WorldDir)
        SmokeBots  = (Convert-ToMountKey $BotsDir)
        ProdWorld  = (Convert-ToMountKey $ProdWorldDir)
        ProdBots   = (Convert-ToMountKey $ProdBotsDir)
    }
}

function Get-MountTableFromJsonConfig {
    param([string]$Text)
    $obj = $Text | ConvertFrom-Json
    $svc = $obj.services.mindcraft
    if (-not $svc) { return $null }
    $list = New-Object System.Collections.Generic.List[object]
    foreach ($v in @($svc.volumes)) {
        if ($null -eq $v) { continue }
        $list.Add([pscustomobject]@{ Type = [string]$v.type; Source = [string]$v.source; Target = [string]$v.target })
    }
    return $list
}

# 覆盖文件自身的静态自检：把"被人改回生产路径"挡在 docker 之前（不需要 docker 就能判）
function Test-SmokeComposeFileStatic {
    param([string]$Path)
    $problems = New-Object System.Collections.Generic.List[string]
    if (-not (Test-Path -LiteralPath $Path)) {
        $problems.Add('覆盖文件不存在：' + $Path)
        return $problems
    }
    $txt = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
    # 只看 YAML 的**有效行**：注释里写 "../server/world" 不构成挂载（也不能被误判），
    # 但注释**恰好**是最容易被"顺手改回去"的地方，所以下面还会校验两条副本挂载必须在场。
    $effective = (@($txt -split "`r?`n" | Where-Object { $_.TrimStart() -notmatch '^#' }) -join "`n")
    if ($effective -match '\.\./server/world') { $problems.Add('覆盖文件里出现生产存档挂载（基础文件那条 `../server/world`，被写回来了）') }
    if ($effective -match '(?m)^\s*-\s*(\./)?bots:/app/bots\s*$') { $problems.Add('覆盖文件里出现生产 bots 挂载（`./bots:/app/bots`，被写回来了）') }
    foreach ($pair in @(@('world', '/app/world'), @('bots', '/app/bots'))) {
        $leaf = $pair[0]; $target = $pair[1]
        # 期望形状： ./tmp/smoke-${SMOKE_ID:?…}/<leaf>:<target>
        $pat = '(?m)^\s*-\s*\./tmp/smoke-\$\{SMOKE_ID:[^\r\n}]*\}/' + $leaf + ':' + [regex]::Escape($target) + '\s*$'
        if ($txt -notmatch $pat) { $problems.Add(('覆盖文件里找不到指向副本的挂载：./tmp/smoke-${SMOKE_ID}/' + $leaf + ':' + $target)) }
    }
    return $problems
}

# 主门禁：吃 `compose config` 的输出（优先 JSON；v1/老版本退回文本并做保守子串断言）
function Test-SmokeMountIsolation {
    param([string]$JsonText, [string]$TextConfig)
    $problems = New-Object System.Collections.Generic.List[string]
    $keys = Get-MountKeys

    $mounts = $null
    if ($JsonText) {
        try { $mounts = Get-MountTableFromJsonConfig -Text $JsonText }
        catch { $problems.Add('compose config --format json 的输出解析不了：' + $_.Exception.Message) }
    }

    if ($mounts -and $mounts.Count -gt 0) {
        foreach ($t in @('/app/world', '/app/bots')) {
            $sel = @($mounts | Where-Object { $_.Target -eq $t })
            if ($sel.Count -ne 1) {
                $problems.Add(('容器内 {0} 在解析结果里出现 {1} 次（必须恰好 1 次）' -f $t, $sel.Count))
                continue
            }
            $m = $sel[0]
            $src = Convert-ToMountKey $m.Source
            $want = if ($t -eq '/app/world') { $keys.SmokeWorld } else { $keys.SmokeBots }
            if ($m.Type -ne 'bind') { $problems.Add(('容器内 {0} 不是 bind mount（type={1}）' -f $t, $m.Type)) }
            if (-not $src.EndsWith($want)) {
                $problems.Add(('容器内 {0} 的源不是烟测副本：{1}' -f $t, $m.Source))
            }
            if ($src.EndsWith('/server/world')) {
                $problems.Add(('容器内 {0} 仍指向**生产存档**：{1}' -f $t, $m.Source))
            }
            if ($src.EndsWith('/mindcraft/bots')) {
                $problems.Add(('容器内 {0} 仍指向**生产 bots**：{1}' -f $t, $m.Source))
            }
        }
        return $problems
    }

    # ── 退路：拿不到 JSON（compose v1 / 不支持 --format json）就用文本做**保守**断言。
    #    宁可误报（判失败让人查）也不放过（放过的代价是生产存档）。
    if (-not $TextConfig) {
        $problems.Add('既拿不到 JSON 也拿不到文本的 compose 解析结果，无法确认挂载隔离')
        return $problems
    }
    $t = ($TextConfig -replace '\\', '/')
    if ($t -match '(^|[\s:])\.\./server/world') { $problems.Add('解析结果里仍出现 ../server/world') }
    if ($t -match 'server/world:/app/world') { $problems.Add('解析结果里仍出现 server/world:/app/world') }
    if ($t -match '(^|[\s:])\./bots:/app/bots') { $problems.Add('解析结果里仍出现 ./bots:/app/bots') }
    foreach ($leaf in @('world', 'bots')) {
        $needle = 'tmp/smoke-' + $SmokeId + '/' + $leaf
        if ($t -notmatch [regex]::Escape($needle)) { $problems.Add(('解析结果里找不到副本挂载 ' + $needle)) }
    }
    return $problems
}

# 只删自己这一层副本目录（路径形状不对就拒绝删 —— 这段代码手里握着 -Recurse -Force）
function Clear-SmokeRoot {
    if (-not (Test-Path -LiteralPath $SmokeRoot)) { return $true }
    try {
        $full = [System.IO.Path]::GetFullPath($SmokeRoot)
        $parent = [System.IO.Path]::GetFullPath((Split-Path -Parent $full))
        $expectParent = [System.IO.Path]::GetFullPath((Join-Path $MindDir 'tmp'))
        if ((Split-Path -Leaf $full) -ne ('smoke-' + $SmokeId) -or $parent -ne $expectParent) {
            Write-Warn2 ('拒绝删除形状可疑的路径（不是 mindcraft/tmp/smoke-' + $SmokeId + '）：' + $full)
            return $false
        }
        Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction Stop
        return -not (Test-Path -LiteralPath $full)
    }
    catch {
        Write-Warn2 ('副本目录删除失败：' + $_.Exception.Message)
        return $false
    }
}

# ──────────────────────────────────────────────────────────────
# 状态：world_id sidecar（宿主可见 = 挂载真的生效）+ 任务板库指纹
# ★ OPS-01 之后这两处读的都是**副本目录**（$WorldDir/$BotsDir 指向 tmp/smoke-<id>）：
#   断言含义不变（写进去的东西必须落在宿主可见的 bind mount 里、restart 后一字节不变），
#   但"写坏"的代价从"唯一生产存档"降到"一次性副本"。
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
    # ★ OPS-13（2026-11-15 审计）：**不落盘**。修前是「把 JS 写进 %TEMP%/mc-board-count-*.mjs，
    #   再 node 执行那个文件」，两个问题：
    #     ① 写与执行之间没有完整性校验 —— Set-Content 半截失败/磁盘满时，node 会去执行一个
    #        截断的脚本，报错文本像「烟测失败」，把人引向错误方向；
    #     ② 进程被强杀时 finally 里的清理不会跑，可执行 .mjs 就永久留在 %TEMP%。
    #   现在用 `node --input-type=module -e <源>`（与 Dockerfile:109 校验 web-dist 的做法同款）：
    #   源在内存里，没有文件、没有被截断的可能、也就没有「清理遗漏」这个状态。
    #   ⚠️ 参数位置与「脚本文件模式」不同：`node -e '<code>' <arg…>` 时
    #      process.argv = [node, <arg…>]（**没有**脚本路径），所以 db 路径是 argv[1]。
    #      助手内部写成 argv[2] 优先、退回 argv[1]，两种调用方式都能用。
    $nodeArgs = @('--input-type=module', '-e', $script:BoardHelperSrc, $state.Db)
    $r = Invoke-Capture -Command @('node') -Arguments $nodeArgs
    if ($r.Code -ne 0 -and ($r.Text -match 'experimental') ) {
        # Node 22 早期版本要显式开关；Node 24 起不需要。
        $r = Invoke-Capture -Command @('node') -Arguments (@('--experimental-sqlite') + $nodeArgs)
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
Write-Host ('  compose 文件: ' + (Split-Path -Leaf $ComposeFile) + ' + ' + (Split-Path -Leaf $ComposeSmokeFile) + '（两份一起用：后者把生产挂载换成一次性副本）')
Write-Host ('  烟测副本    : ' + $SmokeRoot + '（smoke id = ' + $SmokeId + '；结束后删除）')
Write-Host ('  生产目录    : ' + $ProdWorldDir + ' 与 ' + $ProdBotsDir + '（**不挂进容器**，脚本也不写）')
Write-Host ('  project     : ' + $ProjectName + '（独立 project；结束时只 down 它自己）')
Write-Host ('  docker      : ' + $DockerExe)
Write-Host ('  探测命令    : ' + $ProbeExe)
Write-Host ('  宿主端口    : 127.0.0.1:' + $ConsolePort + '（与 compose 的 MINDSERVER_PORT 一致）')

# ──────────────────────────────────────────────────────────────
# [1/8] 前置检查 —— 任何一条不满足都是 SKIP（未验证），不是 FAIL
# ──────────────────────────────────────────────────────────────
Write-Phase '前置检查：compose 文件 / docker / preflight / 端口'

if (-not (Test-Path -LiteralPath $ComposeFile)) {
    Write-Skip ('找不到 compose 文件：' + $ComposeFile) '确认 mindcraft/ 已 clone 到位（scripts/clone-all.ps1）。'
}
Write-Info2 ('compose 文件存在：' + (Split-Path -Leaf $ComposeFile))

# ★ OPS-01：烟测覆盖文件缺失/被改回生产路径 ⇒ **失败（1）而不是 SKIP**。
#   为什么不 SKIP：SKIP 的语义是"本机条件不具备、没测"，而这里仓库自身就带着一条
#   "会写生产存档"的路径 —— 那不是缺条件，是缺陷。也绝不回退到只给基础文件：
#   那正是 OPS-01 要消灭的行为（一跑就把生产存档/生产板库以 rw 挂进容器）。
$smokeFileProblems = @(Test-SmokeComposeFileStatic -Path $ComposeSmokeFile)
if ($smokeFileProblems.Count -gt 0) {
    Stop-Smoke ('烟测覆盖文件不合格（' + $ComposeSmokeFile + '）：' + "`n        " + ($smokeFileProblems -join "`n        ")) '恢复 mindcraft/docker-compose.smoke.yml（它必须把 /app/world 与 /app/bots 指向 ./tmp/smoke-${SMOKE_ID}/…，且**不得**出现 ../server/world 或 ./bots:/app/bots）。本脚本不会在没有它的情况下启动任何容器。'
}
Write-Info2 ('烟测覆盖文件存在且静态自检通过：' + (Split-Path -Leaf $ComposeSmokeFile) + '（两份 compose 文件组合使用，生产目录不进容器）')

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
    # ★ 这条 SKIP 的**射程**要说清（OPS-01 审计的纠正，别把它当"服务端在跑"的保险）：
    #   · 它挡住的只是「**网页面板在跑**」（面板占着 127.0.0.1:8080）——
    #     因为 compose 的宿主端口写死了 8080，面板在跑时容器根本 bind 不上。
    #   · 它**挡不住**「Minecraft 服务端在跑」：手工 `start.bat` 起服 / 只停面板不停服务端时，
    #     8080 是空闲的，本脚本照样会往下跑。（修前这正是最危险的组合：容器会与真服务端
    #     并发写同一份 server/world 与 board.sqlite。）
    #   · 现在这条风险已由隔离消除：容器只写 tmp/smoke-<id> 副本，**不挂**生产目录，
    #     所以"服务端在跑"不再需要在这道 SKIP 里兜。端口冲突仍是硬约束，故保留 SKIP。
    Write-Skip ('宿主 127.0.0.1:' + $ConsolePort + ' 已被占用（**网页面板在跑**才最可能占住它；这条 SKIP 只能证明面板在跑，证明不了 Minecraft 服务端没在跑）') '先关掉面板（powershell -NoProfile -ExecutionPolicy Bypass -File scripts/stop-panel.ps1）再跑烟测；compose 的宿主端口是写死的，本脚本不会替你杀进程。若面板没开却仍被占，用 `netstat -ano | findstr :8091` 看是谁。'
}
Write-Info2 ('宿主 127.0.0.1:' + $ConsolePort + ' 空闲')

# 构建上下文里读不出来的凭据文件会让 buildkit 在**发完上下文之后**才报
# `failed to xattr …: permission denied`（本机实测要 12 分钟）。在这里先花几秒查掉。
$stuckFiles = @(Get-UnreadableCredentialFile -Root $MindDir)
if ($stuckFiles.Count -gt 0) {
    Write-Skip ('构建上下文里有 ' + $stuckFiles.Count + ' 个读不出来的凭据文件（buildkit 会以 failed to xattr 失败）：' + "`n        " + ($stuckFiles -join "`n        ")) '这些文件多半是某次演练/面板被强杀后留下的 token（DACL 被清空 = 谁都读不出来）。修法：icacls "<上面那个文件>" /reset（恢复继承，非破坏）；确认是废弃物再删。'
}
Write-Info2 '构建上下文里没有读不出来的凭据文件（tmp/ 下被强杀留下的 deny-all token 会被这一步拦下）'

# 板计数用的 node 助手：**只存在内存里**（OPS-13）。修前这里会 Join-Path %TEMP% 生成一个
# mc-board-count-<guid>.mjs 并 Set-Content 落盘，再让 node 执行它 —— 现在完全不需要文件。
# ★ 这段源码有两条**硬约束**，改它之前先读：
#   ① **不许出现双引号**。它会被当作一个参数传给 node.exe，而 Windows PowerShell 5.1 在
#      把多行字符串作为原生命令参数传递时会把内嵌的 `"` 弄丢（实测：SQL 里那句
#      "SELECT … WHERE type='table' …" 的双引号被吃掉 ⇒ node 报语法错误，位置正好指向那一行）。
#      所以 SQL 里的标识符不加引号（表名是下面写死的 jobs/team/… 这类普通标识符），
#      字符串一律用单引号，模板串用反引号。
#   ② **纯 ASCII**。PS 5.1 用系统 ANSI 代码页把参数交给原生进程，中文会被转坏；
#      转坏的后果只是提示文本乱码，但没必要冒这个险（本段文字只产出英文诊断信息，
#      中文解释留在这里的 PowerShell 注释里）。
$script:BoardHelperSrc = @'
// compose smoke probe: open the task board DB read-only and print a row-count fingerprint.
// Uses node:sqlite (built-in, no third-party deps); readOnly guarantees this probe never writes.
import { DatabaseSync } from 'node:sqlite'
// In `node -e <code> <arg>` mode argv has no script path, so the DB path is argv[1].
// argv[2] is tried first to stay compatible with the old run-as-a-file invocation.
const dbPath = process.argv[2] || process.argv[1]
if (!dbPath) { console.error('usage: node --input-type=module -e <src> <board.sqlite>'); process.exit(2) }
const db = new DatabaseSync(dbPath, { readOnly: true })
const hasTable = (name) => db.prepare('SELECT COUNT(*) AS n FROM sqlite_master WHERE type=? AND name=?').get('table', name).n > 0
const countOf = (name) => (hasTable(name) ? db.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get().n : null)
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

# ★ OPS-13 的**自检**：上面那段源码必须满足「无双引号 + 纯 ASCII」，否则它作为原生命令参数
#   会被 Windows PowerShell 5.1 拆断（实测：源码里有一句 `"run as a file"` 注释，参数就在那个
#   引号处被切成 4 段，node 只拿到前 384 字符 —— 而且退出码还是 0、输出为空，看起来像
#   「板计数取不到」，最难查的那种失败）。这里在起容器之前就判死，而不是让烟测给出假指纹。
if ($script:BoardHelperSrc -match '"') {
    Stop-Smoke '板计数助手的源码里出现了双引号（OPS-13 约束）' '把 SQL/字符串里的双引号改成单引号或反引号，注释里也别写双引号：PS 5.1 把这段多行源码当原生命令参数传给 node 时会在 `"` 处把参数切断（实测只剩前 384 字符、退出码 0、无输出）。'
}
if ($script:BoardHelperSrc -match '[^\x00-\x7F]') {
    Stop-Smoke '板计数助手的源码里有非 ASCII 字符（OPS-13 约束）' 'PS 5.1 用系统 ANSI 代码页把参数交给原生进程，非 ASCII 会被转坏。诊断文本一律写英文，中文解释留在本脚本的 PowerShell 注释里。'
}

# ★ OPS-13 的"失败兜底"：老版本烟测可能在 %TEMP% 里留下 mc-board-count-*.mjs（被强杀时
#   finally 没跑）。现在不再产生这类文件，但历史遗留应当顺手清掉 —— 前缀是这条脚本自己
#   专用的，不会误伤别人的文件；失败就跳过（清理不该成为烟测失败的原因）。
$staleHelpers = @(Get-ChildItem -Path ([System.IO.Path]::GetTempPath()) -Filter 'mc-board-count-*.mjs' -File -Force -ErrorAction SilentlyContinue)
if ($staleHelpers.Count -gt 0) {
    foreach ($f in $staleHelpers) { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction SilentlyContinue }
    Write-Info2 ('清掉了 ' + $staleHelpers.Count + ' 个旧版本遗留的 mc-board-count-*.mjs（OPS-13 之后不再产生）')
}

# ──────────────────────────────────────────────────────────────
# 主流程（finally 里只清理自己的 project）
# ──────────────────────────────────────────────────────────────
$token = New-Token
$baseUrl = 'http://127.0.0.1:' + $ConsolePort
$consoleUrl = $baseUrl + '/console?token=' + $token

# docker 在 WSL 里时，-f 必须给 /mnt/... 形式（两份 compose 文件都要转换）
$composeFileArgs = @('-f', $ComposeFile, '-f', $ComposeSmokeFile)
if ($dockerCmd[0] -eq 'wsl') {
    $composeFileArgs = @('-f', (Convert-ToWslPath $ComposeFile), '-f', (Convert-ToWslPath $ComposeSmokeFile))
}

# ★ t6：可选显式 project-directory（默认空 ⇒ 不出现这个参数，行为与以前逐字一致）。
#   给了就必须是 docker 那一侧能解析的形态：wsl 时用同一套 Convert-ToWslPath 翻。
$composeProjectDirArgs = @()
if ($DockerContextPath) {
    $ctx = $DockerContextPath
    if ($dockerCmd[0] -eq 'wsl') { $ctx = Convert-ToWslPath $ctx }
    # 存在性只在"Windows 侧看得见"的形态上检查：/mnt/… 这类 WSL 路径 Windows 侧 Test-Path 必假，
    # 那不是错误（它正是给 docker 那一侧用的形态），不能在这里拦。
    if ($DockerContextPath -notmatch '^/') {
        if (-not (Test-Path -LiteralPath $DockerContextPath)) {
            Stop-Smoke ('-DockerContextPath 指向的目录不存在：' + $DockerContextPath) '给一个真实存在的目录（通常就是 mindcraft/ 的绝对路径），或直接给 /mnt/<盘>/… 形态。'
        }
    }
    $composeProjectDirArgs = @('--project-directory', $ctx)
    Write-Info2 ('compose project-directory（显式指定）：' + $ctx)
}

# ★ OPS-01：副本目录必须在 `up` 之前建好 —— 宿主侧不存在时 docker 会自己建（root 所有、
#   且报错晚于整个 build），先建出来失败点更早、归属也正确。空目录里 first `up` 会生成
#   world-id.json，这正是"挂载真的生效"的证据（只是现在落在副本里）。
if (Test-Path -LiteralPath $SmokeRoot) {
    Write-Warn2 ('副本目录已存在，本次复用（-SmokeId ' + $SmokeId + ' 指定了旧 id）：' + $SmokeRoot)
}
foreach ($d in @($WorldDir, $BotsDir)) {
    if (-not (Test-Path -LiteralPath $d)) {
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
}
if (-not (Test-Path -LiteralPath $WorldDir) -or -not (Test-Path -LiteralPath $BotsDir)) {
    Stop-Smoke ('副本目录建不出来：' + $SmokeRoot) '检查 mindcraft/tmp/ 是否存在、是否有写权限（ACL 被收紧过的话先 icacls "<repo>\mindcraft\tmp" /reset）。'
}
Write-Info2 ('副本目录就绪：' + $WorldDir + ' 与 ' + $BotsDir)

$prevToken = $env:MINDSERVER_TOKEN
$env:MINDSERVER_TOKEN = $token
# ★ OPS-01：SMOKE_ID 与 MINDSERVER_TOKEN 一样，必须活着到 docker CLI 进程
#   （compose 覆盖文件里的 ${SMOKE_ID} 插值靠它）。WSL 转发见下面的 WSLENV 段。
$prevSmokeIdEnv = $env:SMOKE_ID
$env:SMOKE_ID = $SmokeId

# ★ 真机坑（2026-11-14 实测）：docker 在 WSL 里时，token 要跨三道墙才到得了 `docker compose`
#   的插值上下文 —— PowerShell 进程环境 → wsl.exe（**只转发 WSLENV 点名的变量**）→ sudo（`-E`）。
#   第 ① 道由下面两行补（不这么做时，`wsl -e sudo -E docker compose config` 里拿不到 token，
#   compose 的 `:?` 会立刻报"请先设置 MINDSERVER_TOKEN"，而人看到的却是"我明明设了"）。
$prevWslEnv = $env:WSLENV
if ($dockerCmd[0] -eq 'wsl') {
    $wslEnvParts = @($env:WSLENV -split ':' | Where-Object { $_ -ne '' })
    # SMOKE_ID 与 MINDSERVER_TOKEN 走完全相同的三道墙（wsl.exe 只转发 WSLENV 点名的变量）。
    # 漏了它 ⇒ 覆盖文件里的 ${SMOKE_ID:?…} 立刻报错 —— 好在这种失败是"起不来"，
    # 不是"起来了但挂生产"（后者才是不可接受的失败）。
    foreach ($name in @('MINDSERVER_TOKEN', 'SMOKE_ID', 'MINDSERVER_PORT')) {
        $alreadyNamed = @($wslEnvParts | Where-Object { ($_ -split '/')[0] -eq $name })
        if ($alreadyNamed.Count -eq 0) { $wslEnvParts += ($name + '/u') }
    }
    $env:WSLENV = ($wslEnvParts -join ':')
}

$started = $false
$failed = $false
$keep = $false

try {
    # ──────────────────────────────────────────────────────────
    # [2/8] 起容器（独立 project + 临时 token）
    # ──────────────────────────────────────────────────────────
    Write-Phase ('起容器：' + (($composeCmd + (Get-ComposeArgs @('up', '-d', '--build'))) -join ' '))
    # ★ 先用 `compose config` 花 1 秒验证"token 真的到得了 compose 的插值上下文"。
    #   不做这一步时，代价是：--build 跑完 5~15 分钟（npm ci + 原生模块）才在 up 阶段报一句
    #   "请先设置 MINDSERVER_TOKEN"，而且报错点看起来与真实原因（sudo 清了环境变量）无关。
    #   这一条是**前置检查**：不满足就是"未验证"（exit 2），不是断言失败（exit 1）。
    $cfg = Invoke-Capture -Command $composeCmd -Arguments (Get-ComposeArgs @('config')) -WorkDir $MindDir
    if ($cfg.Code -ne 0) {
        $cfgErr = $cfg.Text.Trim()
        # ★ OPS-01：SMOKE_ID 与 TOKEN 是两条独立的插值 —— 报错时必须点名是哪一条，
        #   否则人会去查 token（修错的墙）。SMOKE_ID 缺失时覆盖文件里的 :? 直接报
        #   "required variable SMOKE_ID is missing a value"。
        if ($cfgErr -match 'SMOKE_ID|smoke id not set') {
            Write-Skip ('compose 解析失败：SMOKE_ID 没到得了 docker 进程（烟测覆盖文件插值不了）' + "`n" + $cfgErr) '本脚本会临时设置 $env:SMOKE_ID，并（wsl 前缀时）自动加进 WSLENV；前缀必须带 -E 才能穿过 sudo：-DockerExe "wsl -e sudo -E docker"。无论如何都不会在没有覆盖文件的情况下启动容器 —— 那等于回到 OPS-01 修前的行为。'
        }
        Write-Skip ('compose config 解析失败（退出码 ' + $cfg.Code + '）—— 多半是 MINDSERVER_TOKEN 没到得了 docker 进程' + "`n" + $cfgErr) 'docker 在 WSL 里且经 sudo 调用时，前缀必须带 -E：-DockerExe "wsl -e sudo -E docker"（sudo 默认 env_reset 会清空 MINDSERVER_TOKEN）。'
    }
    if ($cfg.Text -notmatch [regex]::Escape($token)) {
        Write-Skip 'MINDSERVER_TOKEN 没有出现在 compose 插值结果里（token 真的传到了 shell，但没传到 docker 进程）' '同上：给 -DockerExe 前缀加 -E；若你自定义了前缀，确认它不吞掉环境变量（例如 `sudo -n docker` 一定吞）。'
    }
    Write-Info2 'compose config 插值通过：MINDSERVER_TOKEN 已进入容器环境（不是只在宿主 shell 里）'

    # ──────────────────────────────────────────────────────────
    # ★ OPS-01 硬门禁：不看"文件里写了什么"，看 compose **解析结果**里容器实际挂什么。
    #   这一步在 up 之前，不满足就 exit 1 —— 绝不存在"先起来再说、坏了再比对"的路径。
    #   优先用 --format json（结构化、可逐字段断言）；老版本 compose 没有这个开关时
    #   退回文本断言（更保守：宁可误判失败，也不放过生产路径）。
    # ──────────────────────────────────────────────────────────
    $cfgJsonText = ''
    $cj = Invoke-Capture -Command $composeCmd -Arguments (Get-ComposeArgs @('config', '--format', 'json')) -WorkDir $MindDir
    if ($cj.Code -eq 0 -and $cj.Text.TrimStart().StartsWith('{')) {
        $cfgJsonText = $cj.Text
        Write-Info2 'compose config --format json 可用：用结构化挂载表做门禁'
    }
    else {
        Write-Warn2 ('compose config --format json 不可用（退出码 ' + $cj.Code + '）：挂载门禁退回文本断言（更保守）')
    }
    $mountProblems = @(Test-SmokeMountIsolation -JsonText $cfgJsonText -TextConfig $cfg.Text)
    if ($mountProblems.Count -gt 0) {
        $failed = $true
        Stop-Smoke ('挂载隔离门禁未通过 —— 容器会挂到生产目录或挂载形状不符（本项目**拒绝**在这种情况下启动容器）：' + "`n        " + ($mountProblems -join "`n        ")) ('确认 up 时带的是两份文件且顺序正确（基础在前、覆盖在后）：-f docker-compose.yml -f docker-compose.smoke.yml；并确认 SMOKE_ID 到了 docker 进程（WSL 下需 -E）。副本路径应为 mindcraft/tmp/smoke-' + $SmokeId + '/{world,bots}。')
    }
    Write-Ok2 ('挂载隔离门禁通过：/app/world 与 /app/bots 各恰好一条，源是 tmp/smoke-' + $SmokeId + '/…（**不是** server/world 或 mindcraft/bots）')

    $up = Invoke-Capture -Command $composeCmd -Arguments (Get-ComposeArgs @('up', '-d', '--build')) -WorkDir $MindDir -Echo
    if ($up.Code -ne 0) {
        $failed = $true
        Write-Host '  --- compose logs（末 60 行）---' -ForegroundColor Yellow
        Invoke-Capture -Command $composeCmd -Arguments (Get-ComposeArgs @('logs', '--tail', '60')) -WorkDir $MindDir -Echo | Out-Null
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
        Invoke-Capture -Command $composeCmd -Arguments (Get-ComposeArgs @('logs', '--tail', '60')) -WorkDir $MindDir -Echo | Out-Null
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
        Stop-Smoke ('宿主机上看不到 world_id sidecar：' + $before.File) ('说明 `./tmp/smoke-' + $SmokeId + '/world:/app/world` 这条挂载没生效（或 MC_WORLD_DIR 被改）。检查 docker-compose.smoke.yml 的 volumes 与门禁输出；这条挂载丢了，重启容器就会换 world_id，板/队伍"看起来被清空"—— 生产上出现同样现象就是这个原因。')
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
        Write-Warn2 '任务板库这次还不存在（**OPS-01 之后的正常现象**：副本目录是空的，没有生产板数据）。'
        Write-Warn2 '  所以下面"板计数不变"这次只证明"没被创建"，**不能**证明"写入留存"。'
        Write-Warn2 '  这是隔离的代价，也是它的目的：修前这里读的是生产板库，靠"写完再比对"发现损坏 —— 那是拿唯一一份数据做实验。'
        Write-Warn2 '  要覆盖写入留存：对烟测容器里的面板建一条任务（或先用 -SmokeId 指定旧 id 复用上次副本），再重跑；world_id sidecar 那两条断言已覆盖"挂载真的持久化"。'
    }

    # ──────────────────────────────────────────────────────────
    # [5/8] 重启
    # ──────────────────────────────────────────────────────────
    Write-Phase ('重启容器：' + (($composeCmd + (Get-ComposeArgs @('restart'))) -join ' '))
    $rs = Invoke-Capture -Command $composeCmd -Arguments (Get-ComposeArgs @('restart')) -WorkDir $MindDir -Echo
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
        Invoke-Capture -Command $composeCmd -Arguments (Get-ComposeArgs @('logs', '--tail', '60')) -WorkDir $MindDir -Echo | Out-Null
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
        Stop-Smoke ('任务板库的存在状态变了（重启前 ' + $boardBefore.Exists + ' → 重启后 ' + $boardAfter.Exists + '）') ('板库落在容器可写层了：检查 `./tmp/smoke-' + $SmokeId + '/bots:/app/bots` 挂载（容器内 /app/bots 必须就是宿主上的副本目录）。')
    }
    if ($boardBefore.Exists -and ($boardAfter.Fingerprint -ne $boardBefore.Fingerprint)) {
        $failed = $true
        Stop-Smoke ('任务板计数变了：' + $boardBefore.Fingerprint + ' → ' + $boardAfter.Fingerprint) '重启把板数据清掉了/换了库。检查 /app/bots 的挂载源是否仍是同一个副本目录、world_id 是否一致。'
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
        Write-Warn2 ('-KeepOnFailure：保留容器与 project 便于排查。手动清理：' + (($composeCmd + (Get-ComposeArgs @('down', '--remove-orphans'))) -join ' '))
    }
    else {
        $down = Invoke-Capture -Command $composeCmd -Arguments (Get-ComposeArgs @('down', '--remove-orphans', '--rmi', 'local')) -WorkDir $MindDir -Echo
        if ($down.Code -eq 0) {
            Write-Ok2 ('已清理 project ' + $ProjectName + '（容器/网络/本项目构建的镜像）')
        }
        else {
            Write-Warn2 ('清理未完全成功（退出码 ' + $down.Code + '）：手动执行 ' + (($composeCmd + (Get-ComposeArgs @('down', '--remove-orphans', '--rmi', 'local'))) -join ' '))
        }
    }
    Write-Info2 '宿主侧的存档与任务板数据不是 volume，down 不会删它们（这正是要验证的持久化）。'

    # ★ OPS-01：副本目录无条件清理（与 project 清理同理：留着就是给下一个人埋雷 ——
    #   而且它会一直躺在 mindcraft/tmp 里，下次有人 tar/复制目录就顺手带走了）。
    #   -KeepOnFailure 只保留**容器**现场（排查 /console / 日志用），副本照删：
    #   真要复现，用 -SmokeId <id> 重跑；要留副本看内容，先手工复制出来。
    if (Clear-SmokeRoot) {
        Write-Ok2 ('已清理副本目录：' + $SmokeRoot)
    }
    else {
        Write-Warn2 ('副本目录未能完全清理：' + $SmokeRoot + '（手动：docker 在 WSL 里时可能由 root 建出文件，`wsl -e sudo -n rm -rf ' + (Convert-ToWslPath $SmokeRoot) + '`）')
    }

    # ★ OPS-13：这里**不再**需要删临时 .mjs —— 板计数助手只在内存里（node -e）。
    #   留着这一行注释是有意的：将来若有人"为了方便"把助手改回落盘，必须同时把清理加回来。
    if ($null -eq $prevToken) { Remove-Item Env:\MINDSERVER_TOKEN -ErrorAction SilentlyContinue }
    else { $env:MINDSERVER_TOKEN = $prevToken }
    # SMOKE_ID 同样是"借来用一次"的变量，不能给调用方留副作用。
    if ($null -eq $prevSmokeIdEnv) { Remove-Item Env:\SMOKE_ID -ErrorAction SilentlyContinue }
    else { $env:SMOKE_ID = $prevSmokeIdEnv }
    # WSLENV 也要还原：本脚本只是借它转发一次临时 token，不该给调用方留下副作用。
    if ($null -eq $prevWslEnv) { Remove-Item Env:\WSLENV -ErrorAction SilentlyContinue }
    else { $env:WSLENV = $prevWslEnv }
}

Write-Host ''
Write-Host ('compose 烟测通过：project ' + $ProjectName + ' 的 /console 可用，且 restart 前后 world_id 与板计数一致。') -ForegroundColor Green
Write-Host ('数据边界：全程只写一次性副本 ' + $SmokeRoot + '（已删除）；生产 server/world 与 mindcraft/bots 从未挂进容器。') -ForegroundColor DarkGray
Write-Host '提醒：这条证据只覆盖"本机 compose 起得来 + 挂载真的持久化"；镜像分发/多机部署不在它的射程内。' -ForegroundColor DarkGray
exit 0

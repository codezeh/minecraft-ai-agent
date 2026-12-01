<#
.SYNOPSIS
    隔离服 E2E：一条命令完成「起服 → 跑场景 → 断言 → 停服 → 重置世界 → 汇总」。

.DESCRIPTION
    第四轮审计 ③ 的问题：18 个 `*_live.mjs` 全都要求**人工先把测试服开好**，没有起服/重置脚本，
    场地靠 `fill`/`forceload` 自建、跑完不复位 —— 于是"跑过一次"和"能重复跑"是两件事。

    这个脚本把那套手工流程固化成一条命令，并且每条断言都可重复执行：

      1. 在 `data/tmp/e2e/<scenario>/` 建一个**一次性运行目录**（不碰 server-test，也不碰生产服）
         · server.properties 来自 test-template（端口 25566 / RCON 25576、超平坦、离线、关白名单）
         · world/ 来自 test-template/world（干净模板世界）
         · libraries/ versions/ cache/ 用 junction 指到 data/server-test（只读复用，避免每次拷 158MB）
      2. 起服（JDK 21 + data/server/server.jar），等日志出现 `Done (`，再用 RCON 确认真的能下指令
      3. 跑场景（claims / restart）
      4. 停服（RCON `stop`，超时再强杀）
      5. 重置：删掉本次世界，从模板重建；并**校验**运行目录与模板逐文件一致（重置生效的证据）
      6. 汇总 PASS/FAIL，退出码 0/1

    每个场景用独立的 `MC_BOTS_ROOT`，所以板库（claims）、bot 记忆都落在运行目录里，
    不会污染仓库的 `mindcraft/bots/`，重置时一起消失。

.PARAMETER Scenario
    claims  —— 多 bot 抢单争用（驱动 tools/t37_claims_contention_live.mjs）
    restart —— 重启恢复（箱子 / 熔炉进度 / bot 记忆跨停服存活）
    chest   —— bot **主动**存/取箱子 + 物品守恒（驱动 tools/e2e_chest_store_live.mjs，T23 覆盖缺口）
    firstnight
            —— **t7 真机回归**（用户 2026-11-20 明确取舍：远程部署/后端分层/寻路重构先不做，
               时间花在这条真实回归上）：新建 bot → 入服 → 跟随「跟着我」→ 采集「砍4块木头」
               核对背包 +N → 长任务取消（不再产出）→ 正常停服 → **冷备 + 校验三个维度**。
               模型回复走本地固定 stub（tools/fixtures/mock_llm.mjs，无 API key），
               所以这条测的是**游戏与任务行为**，不是模型这次答得怎么样。
               驱动脚本：mindcraft/tools/e2e_first_contact_live.mjs（步骤 1~4）+ 本脚本（步骤 5）。
    w4g     —— W4g 隔离服真机项：隧道、梯子攀爬、10 轮深水横渡

    idle    —— **空闲不自造板单**（驱动的体验修复：挂机时她不再自己按"缺什么"造板单去挖矿）。
               起真 agent 后**不派任何指令**，各观察 60 秒，**双向断言**：
                 · 默认（MC_IDLE_SELF_JOBS 未设）→ 板上 0 张、自造 0 张、agent.log 里
                   `executing code` 0 次；
                 · 对照（MC_IDLE_SELF_JOBS=1）→ 自造 ≥1 张且 `executing code` > 0。
               只验前者会让"调度器被改死、什么都不发生"也变绿，所以两半缺一不可。
               判据来源：板库 SQLite `jobs` 表快照 + agent.log 计数。
               驱动脚本：mindcraft/tools/e2e_idle_guard.mjs。
    all     —— claims / restart / chest / idle 四个都跑。
               **不含 firstnight**：它要额外起 agent、跑冷备与三维度校验（耗时远长于其它四个，
               且会产出备份产物），需要时显式 `-Scenario firstnight`。

.PARAMETER KeepRun
    保留运行目录（默认跑完删除，只在排查时用）。

.PARAMETER SkipReset
    跑完不重置世界（默认重置；仅用于排查"重置前后差异"）。

.PARAMETER BootTimeoutSec
    等 `Done (` 的上限秒数，默认 180。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e.ps1 -Scenario restart
    起服 → 建场地 → 停服 → 起服 → 断言 → 停服 → 重置 → 汇总。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e.ps1 -Scenario all
    两个场景顺序跑（每个场景独立运行目录，互不影响）。

.NOTES
    ★ 本机只有 Windows PowerShell 5.1，**没有 pwsh**（PowerShell 7）。所以示例统一写
      `powershell -NoProfile -ExecutionPolicy Bypass -File`；装了 pwsh 的机器把它换成 `pwsh` 亦可。
      （R10 实测：写在文档里的 `pwsh ...` 在这台机器上直接跑不了。）
    退出码：0 = 全部场景/断言通过；1 = 有失败（逐条 PASS/FAIL 已打印，日志留在运行目录）。
#>
[CmdletBinding()]
param(
    [ValidateSet('claims', 'restart', 'chest', 'firstnight', 'w4g', 'idle', 'all')]
    [string]$Scenario = 'restart',
    [switch]$KeepRun,
    [switch]$SkipReset,
    [int]$BootTimeoutSec = 180
)

$ErrorActionPreference = 'Stop'

# ── 路径 ──────────────────────────────────────────────────────────
# ★ t3-clean-checkout（P1，2026-11-20）：这里原来写 $RepoRoot/'server/server.jar' 与
#   $RepoRoot/'tmp/e2e'（**旧布局**）。仓库 2026-11-16 已改成 data/ 布局，路径真源是
#   scripts/lib/repo_paths.ps1 —— 旧写法在干净检出里只会得到一句
#   「缺少必需路径 …\server\server.jar」，而真正的修法（跑 provision）根本没被提到。
#   现在四个路径全部从 repo_paths 取；jar 用 server_jar.ps1 解析（server.jar 优先，
#   兼容历史 paper-*.jar 命名），缺什么在**启动前**逐条说清。
$ScriptDir  = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot   = Split-Path -Parent $ScriptDir
. (Join-Path $ScriptDir 'lib/repo_paths.ps1')
# repo_paths.ps1 自带 Set-StrictMode -Version Latest，dot-source 后**会留在本脚本作用域**；
# 而本脚本大量依赖"未初始化即 $null"（如 finally 里的 $runDir），故立刻还原默认行为。
Set-StrictMode -Off
. (Join-Path $ScriptDir 'lib/server_jar.ps1')

$MindDir    = Get-RepoPath 'mindcraft' -Root $RepoRoot
$TemplateDir= Join-Path $RepoRoot 'test-template'
$ServerDir  = Get-RepoPath 'server' -Root $RepoRoot        # data/server（jar/config/world）
$SrvTestDir = Get-RepoPath 'serverTest' -Root $RepoRoot    # data/server-test（libraries 复用源）
$RunRoot    = Join-Path (Get-RepoPath 'tmp' -Root $RepoRoot) 'e2e'   # data/tmp/e2e/<scenario>

$ServerJarInfo = Resolve-ServerJar -ServerDir $ServerDir
$ServerJar     = $ServerJarInfo.Path

$RCON_PORT = 25576
$MC_PORT   = 25566
$MS_PORT   = 18093      # t37 内置 mindserver 用的端口（固定值写死在 t37 里）

$script:Results = @()
$script:CurrentScenario = ''
$script:JavaPids = @()

function Write-Step {
    param([string]$Message)
    Write-Host ''
    Write-Host ('=' * 78) -ForegroundColor DarkGray
    Write-Host $Message -ForegroundColor Cyan
    Write-Host ('=' * 78) -ForegroundColor DarkGray
}
function Write-Ok   { param([string]$m) Write-Host ('  PASS  ' + $m) -ForegroundColor Green }
function Write-Bad  { param([string]$m) Write-Host ('  FAIL  ' + $m) -ForegroundColor Red }

function Add-Result {
    param([string]$Name, [bool]$Pass, [string]$Detail = '')
    $script:Results += [pscustomobject]@{ Scenario = $script:CurrentScenario; Name = $Name; Pass = $Pass; Detail = $Detail }
    if ($Pass) { Write-Ok "$Name —— $Detail" } else { Write-Bad "$Name —— $Detail" }
}

function Stop-E2E {
    param([string]$Message, [string]$Fix = '')
    Write-Host ''
    Write-Host ('  FATAL ' + $Message) -ForegroundColor Red
    if ($Fix) { Write-Host ('        修复：' + $Fix) -ForegroundColor Yellow }
    Write-Host ''
    exit 1
}

# ── 找 JDK ────────────────────────────────────────────────────────
function Resolve-Java {
    # R6 #53：原来取 $cands[0]（顺序不确定）；多 JDK 时可能拿到 17，报错却只说"起服超时"。
    $cands = @(Get-ChildItem -Path (Join-Path $RepoRoot '.tools') -Filter 'jdk*' -Directory -ErrorAction SilentlyContinue |
               ForEach-Object { Join-Path $_.FullName 'bin/java.exe' } | Where-Object { Test-Path $_ })
    if ($cands.Count -eq 0) { Stop-E2E '找不到 JDK：.tools/jdk*/bin/java.exe' '把 JDK 21 放到 .tools/ 下（与 data/server/server.jar 配套），或先跑 scripts/provision.ps1 -JdkZip/-JavaHome。' }
    $best = $null
    foreach ($c in $cands) {
        $ver = $null
        $prevEap = $ErrorActionPreference
        $raw = $null
        try {
            # 修（PS 5.1 专属坑）：本脚本 EAP=Stop 时，java -version 把版本行写到 stderr，
            # 经 2>&1 会变成 ErrorRecord 并抛 NativeCommandError，被 catch 吞掉 ⇒ 版本号恒 null，
            # 上层报 "解析不出任何 JDK 的主版本号"。这里只在读版本时临时降级为 Continue
            # （与 Invoke-Rcon 同法），读完立刻还原；不用 -ErrorAction 掩盖真错。
            $ErrorActionPreference = 'Continue'
            $raw = (& $c -version 2>&1 | Select-Object -First 1) -join ' '
        } catch { } finally { $ErrorActionPreference = $prevEap }
        if ($raw -match 'version "(\d+)(?:\.(\d+))?') { $ver = if ($Matches[1] -eq '1') { [int]$Matches[2] } else { [int]$Matches[1] } }
        if ($null -eq $ver) { continue }
        if ($null -eq $best -or $ver -gt $best.Ver) { $best = [pscustomobject]@{ Path = $c; Ver = $ver } }
    }
    if (-not $best) { Stop-E2E '解析不出任何 JDK 的主版本号' '手动跑 .tools/jdk*/bin/java.exe -version 看输出。' }
    if ($best.Ver -lt 21) { Stop-E2E ("JDK 主版本是 {0}，Paper 1.21.8 需要 21+" -f $best.Ver) '把 JDK 21 放到 .tools/ 下。' }
    return $best.Path
}

# ── 起服/停服 ─────────────────────────────────────────────────────
# R6 #53：先摘 junction 再 -Recurse 删（PS 5.1 会跟随 junction 删到 server-test 的真数据）。
function Remove-RunDirSafe {
    param([string]$Dir)
    if (-not (Test-Path -LiteralPath $Dir)) { return }
    foreach ($name in @('libraries', 'versions', 'cache')) {
        $link = Join-Path $Dir $name
        if (Test-Path -LiteralPath $link) {
            $item = Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
            if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                cmd /c rmdir "`"$link`"" 2>$null | Out-Null
            }
        }
    }
    Remove-Item -LiteralPath $Dir -Recurse -Force -ErrorAction SilentlyContinue
}

function New-RunDir {
    param([string]$ScenarioName, [string]$RconPassword)

    $runDir = Join-Path $RunRoot $ScenarioName
    Remove-RunDirSafe -Dir $runDir
    New-Item -ItemType Directory -Path $runDir -Force | Out-Null

    # server.properties：模板 + 每次随机的 RCON 密码（密码不进仓库、不进日志）
    $props = Get-Content -LiteralPath (Join-Path $TemplateDir 'server.properties') -Raw -Encoding UTF8
    $props = $props.Replace('__E2E_RCON_PASSWORD__', $RconPassword)
    Set-Content -LiteralPath (Join-Path $runDir 'server.properties') -Value $props -Encoding ASCII -NoNewline

    'eula=true' | Set-Content -LiteralPath (Join-Path $runDir 'eula.txt') -Encoding ASCII

    # 世界：从模板拷（这就是"重置"的来源）
    Copy-Item -LiteralPath (Join-Path $TemplateDir 'world') -Destination (Join-Path $runDir 'world') -Recurse -Force

    # 只读大件：junction 复用 server-test（Paper 的 libraries/versions/cache 合计数百 MB）
    foreach ($d in @('libraries', 'versions', 'cache')) {
        $src = Join-Path $SrvTestDir $d
        $dst = Join-Path $runDir $d
        if (Test-Path -LiteralPath $src) {
            New-Item -ItemType Junction -Path $dst -Target $src | Out-Null
        }
    }
    return $runDir
}

function Start-TestServer {
    param([string]$RunDir, [string]$Java)

    $log = Join-Path $RunDir 'server.log'
    $err = Join-Path $RunDir 'server.err.log'
    $pidFile = Join-Path $RunDir 'server.pid'
    $ctl = Join-Path $MindDir 'tools/e2e_server_ctl.mjs'
    # 取证（第十轮 W5 真机 E2E 发现）：原来每次起服都 `Remove-Item server.log`，
    #   于是一个"起服→停服→再起服"的场景（restart/chest 都是）跑完后，磁盘上只剩**最后一次**
    #   起服的原始日志：第一次的 `Done (x.xxxs)!`、bot 上线/离开、优雅停服的收尾行全被覆盖，
    #   只剩汇总里那句"PASS 第一次起服"。要证明"真起过、真停过"就缺原文。
    #   这里改成**滚动保留**（server.log → .1 → .2），文件名确定、不依赖时间戳，
    #   取证时 `.2` = 第 1 次起服、`.1` = 第 2 次起服、无后缀 = 最后一次。
    #   失败场景本来就保留运行目录（见主流程末尾），所以这些归档不会在出错时被清掉。
    foreach ($base in @('server.log', 'server.err.log')) {
        $cur = Join-Path $RunDir $base
        if (-not (Test-Path -LiteralPath $cur)) { continue }
        for ($i = 2; $i -ge 1; $i--) {
            $prev = Join-Path $RunDir ($base + '.' + $i)
            if (Test-Path -LiteralPath $prev) {
                Move-Item -LiteralPath $prev -Destination (Join-Path $RunDir ($base + '.' + ($i + 1))) -Force
            }
        }
        Move-Item -LiteralPath $cur -Destination (Join-Path $RunDir ($base + '.1')) -Force
    }
    if (Test-Path -LiteralPath $pidFile) { Remove-Item -LiteralPath $pidFile -Force }

    # 用 `cmd /c start /b` 起守护器：让它脱离 PowerShell 的控制台（实测直接 Start-Process 时，
    # 外层 powershell 一收尾，java 会跟着消失 —— 表现为"场景跑到一半服务端没了"）。
    $inner = 'node "' + $ctl + '" --run-dir "' + $RunDir + '" --java "' + $Java + '" --jar "' + $ServerJar +
             '" --log "' + $log + '" --err "' + $err + '"'
    Start-Process -FilePath 'cmd' -ArgumentList @('/c', 'start', '""', '/b', $inner) `
        -WorkingDirectory $MindDir -WindowStyle Hidden | Out-Null

    # 等守护器把 java 的 pid 写出来（它 spawn 完立刻写）
    $deadline = (Get-Date).AddSeconds(30)
    $javaPid = 0
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        if (Test-Path -LiteralPath $pidFile) {
            $txt = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue)
            if ($txt -and [int]::TryParse($txt.Trim(), [ref]$javaPid) -and $javaPid -gt 0) { break }
        }
    }
    if ($javaPid -gt 0) { $script:JavaPids += $javaPid }
    return @{ JavaPid = $javaPid; Log = $log; Err = $err }
}

function Wait-ServerReady {
    param([string]$Log, [int]$TimeoutSec)

    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 2
        $text = ''
        try { $text = Get-Content -LiteralPath $Log -Raw -Encoding UTF8 -ErrorAction SilentlyContinue } catch { }
        if ($text -and $text -match 'Done \(') { return $true }
        if ($text -and $text -match 'You need to agree to the EULA') { Stop-E2E '服务端拒绝启动：EULA 未同意' '运行目录里的 eula.txt 必须为 true。' }
    }
    return $false
}

function Invoke-Rcon {
    param([string]$Command, [switch]$AllowFail)

    # 用 tools/e2e_rcon.mjs 而不是 `node -e "<内联 JS>"`：
    # PS 5.1 把含双引号的内联 JS 传给 node.exe 时会拆参数（实测 RCON 探测因此一直失败）。
    # 传文件 + 单个命令参数没有转义问题。
    $rconTool = Join-Path $MindDir 'tools/e2e_rcon.mjs'
    Push-Location $MindDir
    try {
        # Windows PowerShell 5.1 会把原生命令写到 stderr 的内容变成**终止性**错误；
        # node 正常工作时也会写 stderr，所以这里局部降级，成败只看退出码。
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try { $out = & node $rconTool $Command 2>&1; $code = $LASTEXITCODE }
        finally { $ErrorActionPreference = $prevEap }
    }
    finally { Pop-Location }

    if ($code -ne 0 -and -not $AllowFail) {
        Stop-E2E ("RCON 命令失败：" + $Command) ($out | Out-String).Trim()
    }
    return [pscustomobject]@{ Output = ($out | Out-String); Code = $code }
}

function Test-RconReady {
    param([int]$TimeoutSec = 60)
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 2
        $r = Invoke-Rcon -Command 'list' -AllowFail
        if ($r.Code -eq 0 -and $r.Output -match 'players online') { return $true }
    }
    return $false
}

function Stop-TestServer {
    param([hashtable]$Server, [int]$GraceSec = 60)

    if (-not $Server) { return }
    $javaPid = [int]$Server.JavaPid

    # 优雅停：RCON stop → 等 java 自己退（这样世界才会被正常保存）
    Invoke-Rcon -Command 'stop' -AllowFail | Out-Null
    $deadline = (Get-Date).AddSeconds($GraceSec)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 500
        if ($javaPid -le 0 -or -not (Get-Process -Id $javaPid -ErrorAction SilentlyContinue)) { return $true }
    }
    # 兜底：只 kill 我们自己那个 pid（绝不按名字扫 java —— 可能有人在跑别的服）
    if ($javaPid -gt 0) {
        try { Stop-Process -Id $javaPid -Force -ErrorAction SilentlyContinue } catch { }
        Start-Sleep -Seconds 2
    }
    return $false
}

# ── 世界重置 + 校验 ───────────────────────────────────────────────
function Reset-World {
    param([string]$RunDir)

    $world = Join-Path $RunDir 'world'
    if (Test-Path -LiteralPath $world) { Remove-Item -LiteralPath $world -Recurse -Force }
    Copy-Item -LiteralPath (Join-Path $TemplateDir 'world') -Destination $world -Recurse -Force
}

function Get-WorldFingerprint {
    param([string]$WorldDir)
    $files = Get-ChildItem -LiteralPath $WorldDir -Recurse -File -ErrorAction SilentlyContinue |
             Where-Object { $_.Name -notin @('session.lock') } |
             Sort-Object FullName
    $lines = foreach ($f in $files) {
        $rel = $f.FullName.Substring($WorldDir.Length).Replace('\', '/')
        $h = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash
        "$rel $h"
    }
    return ($lines -join "`n")
}

# ── 场景：claims ─────────────────────────────────────────────────
function Invoke-ClaimsScenario {
    param([string]$RunDir)

    $env:MC_BOTS_ROOT = Join-Path $RunDir 'bots'
    # 阶段 3（2026-11-13 真机验收发现）：**必须隔离 MC_WORLD_DIR**。
    #   否则进程内 createMindServer → prepareBoardDirForCurrentWorld() → currentWorldDir()
    #   会解析到**生产** <repo>/server/world 并在那里懒生成 world-id.json
    #   （实测写进了 w-20261112-4f1ae8ed，createdAt 正好是起服时刻）。
    $env:MC_WORLD_DIR = Join-Path $RunDir 'world'
    # 直接驱动既有 tools/t37_claims_contention_live.mjs。
    # t11 期间它曾被 ① 身份门打死（自建 socket 不带握手 token），当时的临时替代
    # e2e_claims_live.mjs 已删除：t23 给 t37 补了 token（走 tools/lib/ms_token.mjs），
    # 判据只有这一份，不再各写一遍防止漂移。
    $script = Join-Path $MindDir 'tools/t37_claims_contention_live.mjs'
    if (-not (Test-Path -LiteralPath $script)) { Stop-E2E "找不到 $script" 'mindcraft 仓库不完整。' }

    Push-Location $MindDir
    try {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try { $out = & node $script 2>&1; $code = $LASTEXITCODE }
        finally { $ErrorActionPreference = $prevEap }
    }
    finally { Pop-Location }

    $text = ($out | Out-String)
    $text | Set-Content -LiteralPath (Join-Path $RunDir 'scenario-claims.log') -Encoding UTF8

    $passLines = @($text -split "`n" | Where-Object { $_ -match '^PASS ' })
    $failLines = @($text -split "`n" | Where-Object { $_ -match '^FAIL ' })

    Add-Result 'claims 场景脚本全部断言通过' ($code -eq 0 -and $failLines.Count -eq 0) ("退出码=$code, PASS=$($passLines.Count), FAIL=$($failLines.Count)")

    # 关键断言必须**真的出现过**（防止脚本早退却"零失败"）
    $must = @(
        '①A 预约成功',
        '②B 抢同一 key',
        '③B 没落行',
        '④反向对照',
        '⑤ entity 预约泄漏'
    )
    foreach ($m in $must) {
        $hit = ($passLines | Where-Object { $_ -like "*$m*" }).Count -gt 0
        Add-Result ("claims 关键断言出现：" + $m) $hit ($(if ($hit) { '命中' } else { "日志里没有该断言的 PASS 行（见 scenario-claims.log）" }))
    }
}

# ── 场景：restart ────────────────────────────────────────────────
function Invoke-RestartScenario {
    param([string]$RunDir, [string]$Java, [string]$RconPassword)

    $state = Join-Path $RunDir 'restart-expect.json'
    $script = Join-Path $MindDir 'tools/e2e_restart_live.mjs'
    if (-not (Test-Path -LiteralPath $script)) { Stop-E2E "找不到 $script" 'mindcraft 仓库不完整。' }

    $env:MC_BOTS_ROOT = Join-Path $RunDir 'bots'
    # 阶段 3（2026-11-13 真机验收发现）：**必须隔离 MC_WORLD_DIR**。
    #   否则进程内 createMindServer → prepareBoardDirForCurrentWorld() → currentWorldDir()
    #   会解析到**生产** <repo>/server/world 并在那里懒生成 world-id.json
    #   （实测写进了 w-20261112-4f1ae8ed，createdAt 正好是起服时刻）。
    $env:MC_WORLD_DIR = Join-Path $RunDir 'world'
    $env:E2E_RUN_ID = (Get-Date -Format 'yyyyMMddHHmmss')

    # ── 第一次起服：建场地 ──
    $server = Start-TestServer -RunDir $RunDir -Java $Java
    try {
        if (-not (Wait-ServerReady -Log $server.Log -TimeoutSec $BootTimeoutSec)) {
            Stop-E2E '第一次起服超时：日志里没有出现 Done (' "看 $($server.Log)（多半是端口被占或 jar 依赖缺失）"
        }
        if (-not (Test-RconReady)) { Stop-E2E 'RCON 在 60 秒内没准备好' '检查 server.properties 的 enable-rcon/rcon.password。' }
        Add-Result '第一次起服：Done ( 且 RCON 可用' $true "日志 $($server.Log)"

        Push-Location $MindDir
        try {
            $prevEap = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try { $out = & node $script 'stage' '--state' $state 2>&1; $code = $LASTEXITCODE }
            finally { $ErrorActionPreference = $prevEap }
        }
        finally { Pop-Location }
        ($out | Out-String) | Set-Content -LiteralPath (Join-Path $RunDir 'scenario-restart-stage.log') -Encoding UTF8

        $passStage = @($out | Where-Object { $_ -match '^PASS ' }).Count
        $failStage = @($out | Where-Object { $_ -match '^FAIL ' }).Count
        Add-Result 'restart/stage：场地与记忆已就绪' ($code -eq 0 -and $failStage -eq 0) ("退出码=$code, PASS=$passStage, FAIL=$failStage")
        if ($code -ne 0) { Stop-E2E 'stage 阶段失败，后续 verify 没有意义' "见 $(Join-Path $RunDir 'scenario-restart-stage.log')" }
    }
    finally {
        $stopped = Stop-TestServer -Server $server
        Add-Result '第一次停服（优雅退出）' $stopped 'RCON stop → java 进程退出'
    }

    # ── 第二次起服：重启后断言 ──
    $server2 = Start-TestServer -RunDir $RunDir -Java $Java
    try {
        if (-not (Wait-ServerReady -Log $server2.Log -TimeoutSec $BootTimeoutSec)) {
            Stop-E2E '重启后起服超时' "看 $($server2.Log)"
        }
        if (-not (Test-RconReady)) { Stop-E2E '重启后 RCON 未就绪' '' }
        Add-Result '重启后起服：Done ( 且 RCON 可用' $true "日志 $($server2.Log)"

        Push-Location $MindDir
        try {
            $prevEap2 = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try { $out2 = & node $script 'verify' '--state' $state 2>&1; $code2 = $LASTEXITCODE }
            finally { $ErrorActionPreference = $prevEap2 }
        }
        finally { Pop-Location }
        ($out2 | Out-String) | Set-Content -LiteralPath (Join-Path $RunDir 'scenario-restart-verify.log') -Encoding UTF8

        $passV = @($out2 | Where-Object { $_ -match '^PASS ' }).Count
        $failV = @($out2 | Where-Object { $_ -match '^FAIL ' }).Count
        Add-Result 'restart/verify：重启前写的状态都读回来了' ($code2 -eq 0 -and $failV -eq 0) ("退出码=$code2, PASS=$passV, FAIL=$failV")

        foreach ($line in ($out2 | Where-Object { $_ -match '^(PASS|FAIL) ' })) {
            $isPass = $line.StartsWith('PASS')
            Add-Result ('  ' + ($line -replace '^(PASS|FAIL) ', '')) $isPass ''
        }
    }
    finally {
        $stopped2 = Stop-TestServer -Server $server2
        Add-Result '第二次停服（优雅退出）' $stopped2 'RCON stop → java 进程退出'
    }
}

# ── 通用：跑一个 live 脚本并把它的 PASS/FAIL 逐条搬进汇总 ──────
function Invoke-LiveScript {
    param(
        [string]$Script,
        [string]$LogName,
        [string]$RunDir,
        [string]$Title,
        [string[]]$ExtraArgs = @()
    )

    Push-Location $MindDir
    try {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            if ($ExtraArgs.Count -gt 0) { $out = & node $Script @ExtraArgs 2>&1; $code = $LASTEXITCODE }
            else { $out = & node $Script 2>&1; $code = $LASTEXITCODE }
        }
        finally { $ErrorActionPreference = $prevEap }
    }
    finally { Pop-Location }

    $text = ($out | Out-String)
    $text | Set-Content -LiteralPath (Join-Path $RunDir $LogName) -Encoding UTF8

    $passLines = @($text -split "`n" | Where-Object { $_ -match '^\s*PASS\s' })
    $failLines = @($text -split "`n" | Where-Object { $_ -match '^\s*FAIL\s' })
    Add-Result ("$Title —— 脚本全部断言通过") ($code -eq 0 -and $failLines.Count -eq 0) ("退出码=$code, PASS=$($passLines.Count), FAIL=$($failLines.Count)")

    # 逐条搬（与 restart 场景风格一致：每条断言一行汇总）
    foreach ($line in @($passLines + $failLines)) {
        $isPass = $line -match '^\s*PASS\s'
        $name = ($line -replace '^\s*(PASS|FAIL)\s+', '').Trim()
        if ($name.Length -gt 90) { $name = $name.Substring(0, 90) }
        Add-Result ("  " + $name) $isPass ''
    }

    if ($code -ne 0 -and $failLines.Count -eq 0) {
        Add-Result ("$Title —— 退出码非 0 但没有 FAIL 行（脚本异常退出）") $false ("退出码=$code")
    }

    # ★ 已知缺陷显式告警（**不跳过、不降级**：结果仍是 FAIL，只是把"这不是新问题"说清楚）。
    #   背景：docs/audit-r5/fixes/09-chest-e2e.md §9/§10 —— fetch(N) 偶尔会多搬并把账目算错，
    #   表现为「箱子被搬空 / 背包多进 / 技能报只取到 k/N」。在根因修掉之前这里会间歇性红，
    #   所以失败时额外提示一句，避免每次都被当成新的回归来查；但**不会**因此变绿。
    if ($code -ne 0 -and $Script -match 'e2e_chest_store_live') {
        Write-Host '  [已知缺陷] withdraw/fetch 的请求语义被破坏（多搬 + 账目错）—— 见 docs/audit-r5/fixes/09-chest-e2e.md §9/§10' -ForegroundColor Yellow
        Write-Host '             本条仍按 FAIL 计入，不跳过、不放宽断言；根因修复后应自然转绿。' -ForegroundColor Yellow
    }
}

# ── 场景：chest（bot 主动存取 + 物品守恒）────────────────────────
#
# T23 查实的覆盖缺口：restart 场景的箱子物品是 RCON `item replace` 塞进去的、bot 只读回；
# 全仓没有任何 live 工具调用真实技能搬物品。这条补「存 N → 背包-N/箱+N → 守恒 → 取 M → 守恒」，
# 另加三条反证（取不存在的物品 / 满箱存 / 距离过远），防止"永远返回成功"也能过。
function Invoke-ChestScenario {
    param([string]$RunDir, [string]$Java)

    $liveScript = Join-Path $MindDir 'tools/e2e_chest_store_live.mjs'
    if (-not (Test-Path -LiteralPath $liveScript)) { Stop-E2E "找不到 $liveScript" 'mindcraft 仓库不完整。' }
    $env:MC_BOTS_ROOT = Join-Path $RunDir 'bots'
    # 阶段 3（2026-11-13 真机验收发现）：**必须隔离 MC_WORLD_DIR**。
    #   否则进程内 createMindServer → prepareBoardDirForCurrentWorld() → currentWorldDir()
    #   会解析到**生产** <repo>/server/world 并在那里懒生成 world-id.json
    #   （实测写进了 w-20261112-4f1ae8ed，createdAt 正好是起服时刻）。
    $env:MC_WORLD_DIR = Join-Path $RunDir 'world'

    # ── 第一段：起服 → 守恒 + 反证 → 停服 ──
    $server = Start-TestServer -RunDir $RunDir -Java $Java
    try {
        if (-not (Wait-ServerReady -Log $server.Log -TimeoutSec $BootTimeoutSec)) { Stop-E2E '起服超时（chest）' "看 $($server.Log)" }
        if (-not (Test-RconReady)) { Stop-E2E 'RCON 未就绪（chest）' '' }
        Add-Result 'chest：起服就绪（第一段）' $true "日志 $($server.Log)"
        Invoke-LiveScript -Script $liveScript -LogName 'scenario-chest-store.log' -RunDir $RunDir -Title 'chest 主动存取守恒（存16/取8 + 三条反证）'
    }
    finally {
        $stoppedC1 = Stop-TestServer -Server $server
        Add-Result 'chest：停服（第一段，优雅退出）' $stoppedC1 'RCON stop → java 进程退出'
    }

    # ── 第二段：重启后只读校验箱子内容没丢（跨重启守恒）──
    $server2 = Start-TestServer -RunDir $RunDir -Java $Java
    try {
        if (-not (Wait-ServerReady -Log $server2.Log -TimeoutSec $BootTimeoutSec)) { Stop-E2E '重启后起服超时（chest）' "看 $($server2.Log)" }
        if (-not (Test-RconReady)) { Stop-E2E '重启后 RCON 未就绪（chest）' '' }
        Add-Result 'chest：重启后起服就绪（第二段）' $true "日志 $($server2.Log)"
        Invoke-LiveScript -Script $liveScript -LogName 'scenario-chest-persist.log' -RunDir $RunDir -Title 'chest 跨重启守恒（箱内 8 个 oak_log 仍在）' -ExtraArgs @('--verify-persist')
    }
    finally {
        $stoppedC2 = Stop-TestServer -Server $server2
        Add-Result 'chest：停服（第二段，优雅退出）' $stoppedC2 'RCON stop → java 进程退出'
    }
}
# ══════════════════════════════════════════════════════════════════
# 场景：firstnight（t7 真机回归）
#
# 用户 2026-11-20 的取舍：**先不铺远程部署和后端分层、不急着重写寻路**，把时间用在这条
# 真实回归上。所以这里只做一件事，但每步都可判定：
#
#   1) 新建 bot → 断言出现在面板状态里且入服（agents-status.in_game + state-update 里的 position，
#      并与 RCON `data get entity Pos` 交叉核对 —— 面板位置报错了这条会红）
#   2) 跟随「跟着我」→ 断言与玩家距离收敛到 4.5 格内；**目标再挪 13 格后再收敛一次**
#      （一次巧合不算"持续收敛"）
#   3) 采集「砍4块木头」→ 作业 accepted → running → succeeded，且服务端统计的 oak_log 增量 ≥ 4
#   4) 另起长任务（砍 64 块）→ job:stop → cancelled，且取消后 12 秒内背包不再增长
#   5) 正常停服 → 冷备（scripts/backup-world.ps1）→ 校验（scripts/verify-world-backup.ps1）
#      且**三个维度都在包里**（world / world_nether / world_the_end；依赖 t1 的 P0 修复）
#
# 隔离口径（一条都不许破）：
#   · 服务端跑在 data/tmp/e2e/firstnight（模板世界副本），端口 25566/25576/18093；
#   · bot 记忆/任务板走 MC_BOTS_ROOT=运行目录/bots，世界走 MC_WORLD_DIR=运行目录/world；
#   · 冷备用**独立数据根**：MINDCRAFT_DATA_ROOT=<运行目录>/dataroot，其中
#     dataroot/server 是指向运行目录的 junction ⇒ 备份读到的是**本次测试的世界**，
#     仓库的 data/server（真存档）一个字节都不碰。
# ══════════════════════════════════════════════════════════════════
function Invoke-FirstNightScenario {
    param([string]$RunDir, [string]$Java)

    $liveScript = Join-Path $MindDir 'tools/e2e_first_contact_live.mjs'
    if (-not (Test-Path -LiteralPath $liveScript)) { Stop-E2E "找不到 $liveScript" 'mindcraft 仓库不完整（tools/ 被裁剪？）。' }

    # ── 隔离环境（agent 子进程继承这些）──
    $env:MC_BOTS_ROOT    = Join-Path $RunDir 'bots'
    $env:MC_WORLD_DIR    = Join-Path $RunDir 'world'
    $env:MC_PORT         = $MC_PORT
    $env:MINDSERVER_PORT = $MS_PORT

    # ★ 三维度存档的前提：模板 server.properties 里 allow-nether=false ⇒ 下界维度不会被生成，
    #   第 5 步「备份含三个维度」就永远不可能过。本场景把**运行目录里的副本**改成 true
    #   （模板 repo 里的字面量不动 —— 其它场景不需要下界，改模板会影响它们）。
    $propsPath = Join-Path $RunDir 'server.properties'
    $propsRaw  = Get-Content -LiteralPath $propsPath -Raw -Encoding UTF8
    $propsNew  = $propsRaw -replace '(?m)^allow-nether=false\s*$', 'allow-nether=true'
    if ($propsNew -ne $propsRaw) {
        Set-Content -LiteralPath $propsPath -Value $propsNew -Encoding ASCII -NoNewline
    }
    $netherOn = (Get-Content -LiteralPath $propsPath -Raw -Encoding UTF8) -match '(?m)^allow-nether=true\s*$'
    Add-Result 'firstnight：allow-nether=true（否则下界维度不会被生成，第5步无从校验）' $netherOn 'server.properties（运行目录副本）'

    # ── 步骤 1~4：起服 → 跑真 agent → 断言 → 停服 ──
    $server = Start-TestServer -RunDir $RunDir -Java $Java
    try {
        if (-not (Wait-ServerReady -Log $server.Log -TimeoutSec $BootTimeoutSec)) {
            Stop-E2E '起服超时（firstnight）' "看 $($server.Log)（端口被占 / jar 依赖缺失）"
        }
        if (-not (Test-RconReady)) {
            Stop-E2E 'RCON 未就绪（firstnight）' '检查 server.properties 的 enable-rcon / rcon.password。'
        }
        Add-Result 'firstnight：起服就绪（Done ( + RCON 可用）' $true "日志 $($server.Log)"

        # ★ 场地静默必须在**起 agent 之前**做（实测第 6 跑）：模板服是
        #   difficulty=normal + spawn-monsters=true，她进服后每 8 秒被史莱姆打死一次，
        #   死亡会中断所有动作、还会排一张"回去捡东西"的板单 ⇒ 跟随/采集必然时红时绿。
        #   这不是产品缺陷，是测试场地没收拾干净。
        Invoke-Rcon -Command 'difficulty peaceful' | Out-Null
        Invoke-Rcon -Command 'gamerule doMobSpawning false' | Out-Null
        Invoke-Rcon -Command 'gamerule doDaylightCycle false' | Out-Null
        Invoke-Rcon -Command 'time set day' | Out-Null
        Invoke-Rcon -Command 'kill @e[type=!player]' -AllowFail | Out-Null
        Start-Sleep -Seconds 1
        $diffNow = (Invoke-Rcon -Command 'difficulty' -AllowFail).Output
        Add-Result 'firstnight：场地已静默（peaceful + 关刷怪 + 白天）' ($diffNow -match 'peaceful') `
            ("difficulty=" + ($diffNow -replace '\s+', ' ').Trim())

        Invoke-LiveScript -Script $liveScript -LogName 'scenario-firstnight.log' -RunDir $RunDir `
            -Title 'firstnight 步骤1~4（入服 / 跟随 / 采集核对背包 / 取消）' `
            -ExtraArgs @('--run-dir', $RunDir)
    }
    finally {
        $stoppedFN = Stop-TestServer -Server $server
        Add-Result '步骤5a 正常停服（RCON stop → java 自己退出，世界被正常保存）' $stoppedFN '冷备必须在停服后做'
    }

    # ── 步骤 5：冷备 + 校验（独立数据根；绝不碰 data/server 的真存档）──
    $dataRoot  = Join-Path $RunDir 'dataroot'
    $backupOut = Join-Path $dataRoot 'backups'
    $linkDir   = Join-Path $dataRoot 'server'     # ← repo_paths 的 'server'（junction 到运行目录）
    New-Item -ItemType Directory -Path $dataRoot -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $dataRoot 'tmp') -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $dataRoot 'logs') -Force | Out-Null
    New-Item -ItemType Directory -Path $backupOut -Force | Out-Null
    if (Test-Path -LiteralPath $linkDir) { cmd /c rmdir "`"$linkDir`"" 2>$null | Out-Null }
    New-Item -ItemType Junction -Path $linkDir -Target $RunDir | Out-Null

    $psExe = (Get-Process -Id $PID).Path
    $backupLog = Join-Path $RunDir 'scenario-backup.log'
    $verifyLog = Join-Path $RunDir 'scenario-verify-backup.log'
    $oldDataRoot = $env:MINDCRAFT_DATA_ROOT
    $env:MINDCRAFT_DATA_ROOT = $dataRoot
    try {
        # 显式断言：备份源不是 data/server（隔离成立才谈得上"不碰真存档"）
        Add-Result '步骤5b 备份源与真存档隔离（运行目录不在 data/server 下）' `
            (-not $RunDir.StartsWith($ServerDir, [StringComparison]::OrdinalIgnoreCase)) `
            "runDir=$RunDir 真存档=$ServerDir"

        $prevEapB = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            $bOut  = & $psExe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $ScriptDir 'backup-world.ps1') `
                        -OutDir $backupOut -Mode Cold -Keep 5 2>&1
            $bCode = $LASTEXITCODE
        }
        finally { $ErrorActionPreference = $prevEapB }
        ($bOut | Out-String) | Set-Content -LiteralPath $backupLog -Encoding UTF8

        $bText = ($bOut | Out-String)
        Add-Result '步骤5b 冷备成功（backup-world.ps1 exit 0）' ($bCode -eq 0) "exit=$bCode 日志 $backupLog"
        if ($bCode -ne 0) {
            Write-Host '  ---- backup-world.ps1 输出末尾 ----' -ForegroundColor Yellow
            Write-Host (($bText -split "`n" | Select-Object -Last 25) -join "`n") -ForegroundColor Yellow
            Add-Result '步骤5c 备份产物可校验' $false '冷备失败，跳过 verify（失败原因见 scenario-backup.log）'
        }
        else {
            $newest = Get-ChildItem -LiteralPath $backupOut -Directory -ErrorAction SilentlyContinue |
                      Where-Object { $_.Name -notlike '*.partial' -and (Test-Path -LiteralPath (Join-Path $_.FullName 'manifest.json')) } |
                      Sort-Object LastWriteTime -Descending | Select-Object -First 1
            if (-not $newest) {
                Add-Result '步骤5c 备份产物可校验' $false "在 $backupOut 里找不到含 manifest.json 的备份目录"
            }
            else {
                Add-Result '步骤5c 备份产物的 manifest 三个维度都 included=true' `
                    ((Test-FirstNightManifestWorlds -ManifestPath (Join-Path $newest.FullName 'manifest.json')).ok) `
                    (Test-FirstNightManifestWorlds -ManifestPath (Join-Path $newest.FullName 'manifest.json')).detail

                $prevEapV = $ErrorActionPreference
                $ErrorActionPreference = 'Continue'
                try {
                    $vOut  = & $psExe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $ScriptDir 'verify-world-backup.ps1') `
                                 -BackupDir $newest.FullName 2>&1
                    $vCode = $LASTEXITCODE
                }
                finally { $ErrorActionPreference = $prevEapV }
                ($vOut | Out-String) | Set-Content -LiteralPath $verifyLog -Encoding UTF8

                Add-Result '步骤5d verify-world-backup.ps1 全部通过（exit 0）' ($vCode -eq 0) "exit=$vCode 日志 $verifyLog"

                # 三个维度**各要一条** PASS（不许用"整包 ALL PASS"含糊过去）
                $vLines = @($vOut | ForEach-Object { [string]$_ })
                $mustDims = @(
                    @{ Name = 'world';         Pattern = '主世界维度已进包' },
                    @{ Name = 'world_nether';  Pattern = '维度 world_nether 有对应压缩包' },
                    @{ Name = 'world_the_end'; Pattern = '维度 world_the_end 有对应压缩包' }
                )
                foreach ($d in $mustDims) {
                    $hit = @($vLines | Where-Object { $_ -match [regex]::Escape($d.Pattern) -and $_ -match 'PASS' }).Count -gt 0
                    Add-Result ("步骤5e 备份含维度 {0}" -f $d.Name) $hit `
                        ($(if ($hit) { 'verify 有该维度的 PASS 行' } else { "verify 输出里没有『$($d.Pattern)』的 PASS 行（见 scenario-verify-backup.log）" }))
                }
            }
        }
    }
    finally {
        if ($null -ne $oldDataRoot) { $env:MINDCRAFT_DATA_ROOT = $oldDataRoot } else { Remove-Item Env:\MINDCRAFT_DATA_ROOT -ErrorAction SilentlyContinue }
        # junction 必须自己摘掉：PS 5.1 的 Remove-Item -Recurse 会**跟随** junction 删到真数据
        # （R6 #53 的教训），而这里的目标正好是运行目录本身。
        if (Test-Path -LiteralPath $linkDir) { cmd /c rmdir "`"$linkDir`"" 2>$null | Out-Null }
        Remove-Item Env:\MC_PORT -ErrorAction SilentlyContinue
        Remove-Item Env:\MINDSERVER_PORT -ErrorAction SilentlyContinue
    }

    # 失败时把最需要的现场路径**明确打出来**（不许"失败了但不知道看哪"）
    $fnFail = @($script:Results | Where-Object { $_.Scenario -eq 'firstnight' -and -not $_.Pass }).Count
    if ($fnFail -gt 0) {
        Write-Host ("  INFO  firstnight 有 {0} 条失败，现场：" -f $fnFail) -ForegroundColor Yellow
        foreach ($p in @(
            (Join-Path $RunDir 'scenario-firstnight.log'),
            (Join-Path $RunDir 'agent.log'),
            (Join-Path $RunDir 'agent.err.log'),
            (Join-Path $RunDir 'server.log'),
            $backupLog,
            $verifyLog
        )) { Write-Host ("        " + $p) -ForegroundColor DarkGray }
    }
}

<#
.SYNOPSIS
    读备份的 manifest.json，断言**三个维度**都在 worldDimensions 里且 included=true。

.DESCRIPTION
    与 verify-world-backup.ps1 的逐条断言互补：这里看的是"脚本自己记录的意图"，
    verify 看的是"产物里真的有东西"，两边都过才叫三个维度都在。
#>
function Test-FirstNightManifestWorlds {
    param([string]$ManifestPath)
    if (-not (Test-Path -LiteralPath $ManifestPath)) { return @{ ok = $false; detail = "找不到 manifest：$ManifestPath" } }
    try { $m = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return @{ ok = $false; detail = "manifest 不是合法 JSON：$($_.Exception.Message)" } }
    $want = @('world', 'world_nether', 'world_the_end')
    $dims = @($m.worldDimensions)
    $missing = @()
    $detail = @()
    foreach ($w in $want) {
        $d = @($dims | Where-Object { [string]$_.name -eq $w })[0]
        if (-not $d) { $missing += "$w(无记录)"; continue }
        $detail += ("{0}=included:{1}" -f $w, $d.included)
        if ($d.included -ne $true) { $missing += "$w(included=false, reason=$($d.reason))" }
    }
    if ($missing.Count -gt 0) { return @{ ok = $false; detail = "缺维度：" + ($missing -join ', ') + "；全部=" + ($detail -join ' ') } }
    return @{ ok = $true; detail = ($detail -join ' ') }
}

# ══════════════════════════════════════════════════════════════════
# 场景：idle（空闲不自造板单）
#
# 用户真机反馈的体验缺陷：挂机时队友自己按"缺什么"造板单，还真的跑去挖矿，
# 占住 action 槽 ⇒ 玩家下发的指令要排队。t19 给它加了开关（默认关闭）。
# 本场景就是那条修复的**长期护栏** —— 单测只能证明纯函数，这条证明
# "真 agent + 真调度器 + 真板库" 这一整条链。
#
# 断言**双向**（缺一不可，理由见 help 里的说明）：
#   · 默认（MC_IDLE_SELF_JOBS 未设）：空闲 60 秒 → 板上 0 张、自造 0 张、executing code 0 次；
#   · 对照（MC_IDLE_SELF_JOBS=1）：同样 60 秒 → 自造 ≥1 张、executing code > 0。
#
# 隔离：运行目录 data/tmp/e2e/idle（模板世界副本），端口 25566/25576/18093；
#       MC_BOTS_ROOT / MC_WORLD_DIR 都指向运行目录 —— 不碰 data/server 的真存档。
# ══════════════════════════════════════════════════════════════════
function Invoke-W4gScenario {
    param([string]$RunDir, [string]$Java)

    $tunnelScript = Join-Path $MindDir 'tools/w4g_tunnel_climb_live.mjs'
    $waterScript = Join-Path $MindDir 'tools/bench_deepwater.mjs'
    $bankScript   = Join-Path $MindDir 'tools/w4g_swim_bank_live.mjs'
    if (-not (Test-Path -LiteralPath $tunnelScript)) { Stop-E2E "找不到 $tunnelScript" 'mindcraft 仓库不完整。' }
    if (-not (Test-Path -LiteralPath $waterScript)) { Stop-E2E "找不到 $waterScript" 'mindcraft 仓库不完整。' }
    if (-not (Test-Path -LiteralPath $bankScript)) { Stop-E2E "找不到 $bankScript" 'mindcraft 仓库不完整。' }

    $env:MC_BOTS_ROOT = Join-Path $RunDir 'bots'
    $env:MC_WORLD_DIR = Join-Path $RunDir 'world'
    $env:RCON_PORT = '25576'

    $server = Start-TestServer -RunDir $RunDir -Java $Java
    try {
        if (-not (Wait-ServerReady -Log $server.Log -TimeoutSec $BootTimeoutSec)) {
            Stop-E2E '起服超时（w4g）' "看 $($server.Log)"
        }
        if (-not (Test-RconReady)) { Stop-E2E 'RCON 未就绪（w4g）' '检查 server.properties 的 enable-rcon / rcon.password。' }
        Add-Result 'w4g：起服就绪（Done ( + RCON 可用）' $true "日志 $($server.Log)"

        Invoke-Rcon -Command 'difficulty peaceful' | Out-Null
        Invoke-Rcon -Command 'gamerule doMobSpawning false' | Out-Null
        Invoke-Rcon -Command 'gamerule doDaylightCycle false' | Out-Null
        Invoke-Rcon -Command 'time set day' | Out-Null
        Invoke-Rcon -Command 'kill @e[type=!player]' -AllowFail | Out-Null
        Add-Result 'w4g：场地已静默（peaceful + 关刷怪 + 白天）' $true ''

        Invoke-LiveScript -Script $tunnelScript -LogName 'scenario-w4g-tunnel-climb.log' -RunDir $RunDir `
            -Title 'w4g 隧道 + 梯子攀爬真机'

        Invoke-LiveScript -Script $waterScript -LogName 'scenario-w4g-deepwater.log' -RunDir $RunDir `
            -Title 'w4g 深水横渡真机' -ExtraArgs @('10')

        Invoke-LiveScript -Script $bankScript -LogName 'scenario-w4g-swim-bank.log' -RunDir $RunDir `
            -Title 'w4g 深水连续 swim 真机'
    }
    finally {
        $stopped = Stop-TestServer -Server $server
        Add-Result 'w4g：停服（优雅退出）' $stopped 'RCON stop → java 进程退出'
    }
}
function Invoke-IdleScenario {
    param([string]$RunDir, [string]$Java)

    $liveScript = Join-Path $MindDir 'tools/e2e_idle_guard.mjs'
    if (-not (Test-Path -LiteralPath $liveScript)) { Stop-E2E "找不到 $liveScript" 'mindcraft 仓库不完整（tools/ 被裁剪？）。' }

    $env:MC_BOTS_ROOT    = Join-Path $RunDir 'bots'
    $env:MC_WORLD_DIR    = Join-Path $RunDir 'world'
    $env:MC_PORT         = $MC_PORT
    $env:MINDSERVER_PORT = $MS_PORT
    # ★ 外层 shell 若设过这个开关，会污染"默认"模式 ⇒ 先清掉（探针内部再按模式显式设/删）。
    #   不清的话，"默认应当是 0 张"这条断言会被用户环境里的遗留变量变成假红/假绿。
    Remove-Item Env:\MC_IDLE_SELF_JOBS -ErrorAction SilentlyContinue

    $server = Start-TestServer -RunDir $RunDir -Java $Java
    try {
        if (-not (Wait-ServerReady -Log $server.Log -TimeoutSec $BootTimeoutSec)) {
            Stop-E2E '起服超时（idle）' "看 $($server.Log)（端口被占 / jar 依赖缺失）"
        }
        if (-not (Test-RconReady)) { Stop-E2E 'RCON 未就绪（idle）' '检查 server.properties 的 enable-rcon / rcon.password。' }
        Add-Result 'idle：起服就绪（Done ( + RCON 可用）' $true "日志 $($server.Log)"

        # 场地静默：不静默的话她会被怪打死 ⇒ "空闲"变成"死亡→重生→捡东西"，观察不干净
        # （firstnight 已经踩过同一个坑：模板服是 difficulty=normal + spawn-monsters=true）。
        Invoke-Rcon -Command 'difficulty peaceful' | Out-Null
        Invoke-Rcon -Command 'gamerule doMobSpawning false' | Out-Null
        Invoke-Rcon -Command 'gamerule doDaylightCycle false' | Out-Null
        Invoke-Rcon -Command 'time set day' | Out-Null
        Invoke-Rcon -Command 'kill @e[type=!player]' -AllowFail | Out-Null
        $diffIdle = (Invoke-Rcon -Command 'difficulty' -AllowFail).Output
        Add-Result 'idle：场地已静默（peaceful + 关刷怪 + 白天）' ($diffIdle -match 'peaceful') `
            ("difficulty=" + ($diffIdle -replace '\s+', ' ').Trim())

        # 隔离断言：运行目录不在 data/server 下（"不碰真存档"是可判定的，不是口号）
        Add-Result 'idle：运行目录与真存档隔离（不在 data/server 下）' `
            (-not $RunDir.StartsWith($ServerDir, [StringComparison]::OrdinalIgnoreCase)) `
            "runDir=$RunDir 真存档=$ServerDir"

        Invoke-LiveScript -Script $liveScript -LogName 'scenario-idle.log' -RunDir $RunDir `
            -Title 'idle 空闲 60 秒（默认 0 自造 / 对照 自造>0，双向断言）' `
            -ExtraArgs @('--run-dir', $RunDir, '--observe-ms', '60000', '--modes', 'off,on')
    }
    finally {
        $stoppedIdle = Stop-TestServer -Server $server
        Add-Result 'idle：停服（优雅退出）' $stoppedIdle 'RCON stop → java 退出'
        Remove-Item Env:\MC_IDLE_SELF_JOBS -ErrorAction SilentlyContinue
    }

    # 失败时把现场路径明确打出来（与 firstnight 同一口径）
    $idleFail = @($script:Results | Where-Object { $_.Scenario -eq 'idle' -and -not $_.Pass }).Count
    if ($idleFail -gt 0) {
        Write-Host ("  INFO  idle 有 {0} 条失败，现场：" -f $idleFail) -ForegroundColor Yellow
        foreach ($p in @(
            (Join-Path $RunDir 'scenario-idle.log'),
            (Join-Path $RunDir 'agent-idle-off.log'),
            (Join-Path $RunDir 'agent-idle-off.log.err'),
            (Join-Path $RunDir 'agent-idle-on.log'),
            (Join-Path $RunDir 'agent-idle-on.log.err'),
            (Join-Path $RunDir 'server.log')
        )) { Write-Host ("        " + $p) -ForegroundColor DarkGray }
    }
}

# ══════════════════════════════════════════════════════════════════
# 主流程
# ══════════════════════════════════════════════════════════════════
Write-Host ''
Write-Host '隔离服 E2E（第四轮审计 ③）' -ForegroundColor White
Write-Host "  仓库根    : $RepoRoot"
Write-Host "  服务端目录: $ServerDir"
Write-Host "  服务端 jar: $(if ($ServerJar) { $ServerJar + '（' + $ServerJarInfo.Kind + '）' } else { '(缺失)' })"
Write-Host "  复用源    : $SrvTestDir"
Write-Host "  场景      : $Scenario"
Write-Host "  运行根目录: $RunRoot"
Write-Host "  测试服端口: $MC_PORT / RCON $RCON_PORT"

# ── 启动前体检：把「缺什么 + 怎么补」一次列清（而不是启动时才炸）──────────
# t3-clean-checkout（P1）：以前这里只有一句 `Stop-E2E "缺少必需路径：$p"`，而提示语还写的是
# 旧布局（server/server.jar）。干净检出上跑 e2e 的人得到的信息不足以修好——现在逐项说清。
$script:PreflightMissing = New-Object System.Collections.Generic.List[string]

if (-not (Test-Path -LiteralPath $MindDir)) {
    $script:PreflightMissing.Add(("mindcraft 子仓缺失：{0}" -f $MindDir) + "`n" +
        '        补法：mindcraft 是**独立 git 仓库**，父仓检出里没有它。' + "`n" +
        '              pwsh scripts/clone-all.ps1 -LocalSource -Dest <新目录>（本机复现干净检出）' + "`n" +
        '              或 pwsh scripts/clone-all.ps1 -ParentUrl <父仓> -MindcraftUrl <子仓> -Dest <新目录>')
}
else {
    foreach ($rel in @('tools/e2e_server_ctl.mjs', 'tools/e2e_rcon.mjs')) {
        if (-not (Test-Path -LiteralPath (Join-Path $MindDir $rel))) {
            $script:PreflightMissing.Add(("mindcraft 仓不完整：缺少 {0}" -f (Join-Path $MindDir $rel)) + "`n" +
                '        补法：重新 clone 子仓（scripts/clone-all.ps1），别手工拷半个目录。')
        }
    }
}

if (-not $ServerJar) {
    $script:PreflightMissing.Add(("服务端 jar 缺失：{0} 里没有 server.jar / paper-*.jar" -f $ServerDir) + "`n" +
        '        补法：powershell -NoProfile -ExecutionPolicy Bypass -File scripts/provision.ps1' + "`n" +
        '              离线机器：同上再加 -JarFile <本地 paper.jar>（打 / 版本 / sha256 全在 config/paper.json）')
}

if (-not (Test-Path -LiteralPath (Join-Path $TemplateDir 'world'))) {
    $script:PreflightMissing.Add(("模板世界缺失：{0}" -f (Join-Path $TemplateDir 'world')) + "`n" +
        '        补法：test-template/ 是**入库**的，缺它说明检出/解包不完整 —— 重新检出。')
}

if (-not (Test-Path -LiteralPath $SrvTestDir)) {
    $script:PreflightMissing.Add(("只读复用源缺失：{0}" -f $SrvTestDir) + "`n" +
        '        它提供 libraries/ versions/ cache/（合计数百 MB，每次拷不现实，所以用 junction 复用）。' + "`n" +
        '        补法：跑一次正式服让 Paper 生成这三个目录（首次启动会自动生成），' + "`n" +
        '              再把 data/server/{libraries,versions,cache} 整体复制到 data/server-test/ 下。')
}
else {
    foreach ($d in @('libraries', 'versions', 'cache')) {
        if (-not (Test-Path -LiteralPath (Join-Path $SrvTestDir $d))) {
            $script:PreflightMissing.Add(("复用源里缺少 {0}：{1}" -f $d, (Join-Path $SrvTestDir $d)) + "`n" +
                '        后果：该目录不会做 junction，Paper 起服时得自己下载依赖（离线机器会直接卡死/失败）。' + "`n" +
                '        补法：见上一条（从跑过的 data/server 复制过来）。')
        }
    }
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    $script:PreflightMissing.Add('Node 不在 PATH 上：起服守护器（tools/e2e_server_ctl.mjs）与场景脚本都用 node。' + "`n" +
        '        补法：装 Node 22+；或用环境变量 MC_NODE_EXE 指定 node.exe。')
}

if ($script:PreflightMissing.Count -gt 0) {
    Write-Host ''
    Write-Host ('  FATAL 启动前体检未通过：缺 {0} 项' -f $script:PreflightMissing.Count) -ForegroundColor Red
    $i = 0
    foreach ($m in $script:PreflightMissing) {
        $i++
        Write-Host ("        [{0}] {1}" -f $i, $m) -ForegroundColor Yellow
    }
    Write-Host ''
    Write-Host '        补完上面各项后重跑：powershell -NoProfile -ExecutionPolicy Bypass -File scripts/e2e.ps1' -ForegroundColor Yellow
    Write-Host '        （README「从零开始（4 步）」是这条路径的权威步骤）' -ForegroundColor DarkGray
    Write-Host ''
    exit 1
}

$Java = Resolve-Java
Write-Host "  JDK       : $Java"

$env:RCON_PORT = $RCON_PORT
# ★ t21：`all` 纳入 `idle`（约 4 分钟：起服 + 两个 60 秒观察窗），理由：它守的是一条
#   **用户可见的行为**（挂机时她不再自己跑去挖矿），而单测只覆盖纯函数；成本与 chest 同量级。
#   仍**不含 firstnight**（要额外起 agent、跑冷备与三维度校验，且会产出备份产物，明显更重）。
$scenarios = if ($Scenario -eq 'all') { @('claims', 'restart', 'chest', 'idle') } else { @($Scenario) }

try {
    foreach ($sc in $scenarios) {
        $script:CurrentScenario = $sc
        Write-Step "场景：$sc"

        # 端口占用检查（宁可报错，也不要连到别人开的服上做断言）
        # R6 #53：三个端口都要预检（原来只查 MC_PORT，撞 RCON/18093 会伪装成"起服超时"）。
        foreach ($p in @($MC_PORT, $RCON_PORT, $MS_PORT)) {
            $busy = @(Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue)
            if ($busy.Count -gt 0) {
                Stop-E2E "端口 $p 已被占用（pid $($busy[0].OwningProcess)）" '先停掉占用的实例：测试必须跑在自己起的那个实例上。'
            }
        }

        $rconPass = -join ((1..24) | ForEach-Object { 'abcdef0123456789'[(Get-Random -Maximum 16)] })
        $env:RCON_PASSWORD = $rconPass
        $runDir = New-RunDir -ScenarioName $sc -RconPassword $rconPass

        $templateFp = Get-WorldFingerprint -WorldDir (Join-Path $TemplateDir 'world')
        $runFp = Get-WorldFingerprint -WorldDir (Join-Path $runDir 'world')
        Add-Result '起服前世界 = 模板世界（干净起点）' ($templateFp -eq $runFp) '逐文件 sha256 比对'

        if ($sc -eq 'claims') {
            # claims 只需要一个已在跑的服：起→跑→停
            $server = Start-TestServer -RunDir $runDir -Java $Java
            try {
                if (-not (Wait-ServerReady -Log $server.Log -TimeoutSec $BootTimeoutSec)) { Stop-E2E '起服超时（claims）' "看 $($server.Log)" }
                if (-not (Test-RconReady)) { Stop-E2E 'RCON 未就绪（claims）' '' }
                Add-Result 'claims：起服就绪' $true "日志 $($server.Log)"
                Invoke-ClaimsScenario -RunDir $runDir
            }
            finally {
                $stoppedC = Stop-TestServer -Server $server
                Add-Result 'claims：停服（优雅退出）' $stoppedC 'RCON stop → java 进程退出'
            }
        }
        elseif ($sc -eq 'restart') {
            Invoke-RestartScenario -RunDir $runDir -Java $Java -RconPassword $rconPass
        }
        elseif ($sc -eq 'w4g') {
            Invoke-W4gScenario -RunDir $runDir -Java $Java
        }
        elseif ($sc -eq 'firstnight') {
            # t7 真机回归：入服 / 跟随 / 采集核对背包 / 取消 / 停服 + 冷备三维度校验
            Invoke-FirstNightScenario -RunDir $runDir -Java $Java
        }
        elseif ($sc -eq 'idle') {
            # t21：空闲不自造板单 —— 双向断言（默认 0 自造 / 对照 自造>0）
            Invoke-IdleScenario -RunDir $runDir -Java $Java
        }
        else {
            # chest：两段起服 —— 第一段做守恒+反证，第二段验证跨重启不丢
            Invoke-ChestScenario -RunDir $runDir -Java $Java
        }

        # ── 重置：世界回模板，运行目录清掉（下次从零开始）──
        if (-not $SkipReset) {
            Reset-World -RunDir $runDir
            $afterFp = Get-WorldFingerprint -WorldDir (Join-Path $runDir 'world')
            Add-Result '重置后世界 = 模板世界（重置生效）' ($templateFp -eq $afterFp) '逐文件 sha256 比对'
        }

        # ★ 真机验收发现：失败场景原来把运行目录一起删掉 ⇒ 最需要的现场（scenario-*.log）消失，
        #   取证只能加 -KeepRun 重跑一轮。现在：**失败时自动保留**，成功时仍按 -KeepRun 决定。
        $scenarioFailed = @($script:Results | Where-Object { $_.Scenario -eq $sc -and -not $_.Pass }).Count
        if (-not $KeepRun -and $scenarioFailed -eq 0) {
            Remove-RunDirSafe -Dir $runDir
        }
        else {
            $why = if ($KeepRun) { '-KeepRun' } else { "本场景有 $scenarioFailed 条失败，保留现场" }
            Write-Host "  INFO  保留运行目录：$runDir（$why）" -ForegroundColor DarkGray
        }
    }
}
finally {
    # 只清**本脚本自己起的**进程；绝不 `Get-Process java | Kill` ——
    # 这台机器上可能同时有别人开的测试服/主服，一刀切会把别人的跑批打断。
    foreach ($jp in @($script:JavaPids)) {
        if (-not $jp) { continue }
        try { Stop-Process -Id $jp -Force -ErrorAction SilentlyContinue } catch { }
    }
    $left = @(Get-Process java -ErrorAction SilentlyContinue)
    if ($left.Count -gt 0) {
        Write-Host ("  INFO  机器上还有 $($left.Count) 个 java 进程（可能是别人的跑批，未动）") -ForegroundColor DarkGray
    }
    Remove-Item Env:\MC_BOTS_ROOT -ErrorAction SilentlyContinue
    Remove-Item Env:\MC_WORLD_DIR -ErrorAction SilentlyContinue
    Remove-Item Env:\E2E_RUN_ID -ErrorAction SilentlyContinue
    # R6 #53：异常路径（Stop-E2E 直接 exit 1）原来会把 junction 留到下一轮。
    if (-not $KeepRun -and $runDir) { Remove-RunDirSafe -Dir $runDir }
}

# ── 汇总 ─────────────────────────────────────────────────────────
Write-Step '汇总'
foreach ($r in $script:Results) {
    $tag = if ($r.Pass) { 'PASS' } else { 'FAIL' }
    $color = if ($r.Pass) { 'Green' } else { 'Red' }
    Write-Host ("  [{0}] {1,-6} {2} {3}" -f $r.Scenario, $tag, $r.Name, $(if ($r.Detail) { "—— " + $r.Detail } else { '' })) -ForegroundColor $color
}
$ok = @($script:Results | Where-Object { $_.Pass }).Count
$all = $script:Results.Count
Write-Host ''
if ($all -eq 0) {
    Write-Host '没有任何断言被执行 —— 视为失败' -ForegroundColor Red
    exit 1
}
if ($ok -eq $all) {
    Write-Host ("E2E 通过：$ok/$all 条断言全部通过") -ForegroundColor Green
    exit 0
}
Write-Host ("E2E 失败：$ok/$all 条通过，$($all - $ok) 条失败") -ForegroundColor Red
exit 1

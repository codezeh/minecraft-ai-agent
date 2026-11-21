#Requires -Version 5.1
<#
.SYNOPSIS
    正式发版验收入口：**双仓组合锁 + 产物清单 + compose 启动冒烟**，三项串成一条命令，
    任一失败整体非零；「未验证」不算通过（退出码 2）。

.DESCRIPTION
    为什么需要这个入口（t6 / P1）：
      发版前要同时成立三件事，以前分散在三个脚本里，谁都不会一次跑全：
        ① 双仓组合对得上   —— node scripts/compat-lock.mjs --verify（锁绑提交，不绑工作树字节）
        ② 产物 ↔ 源码 ↔ 清单 一致 —— scripts/release.ps1 -VerifyOnly
        ③ compose 真起容器冒烟      —— scripts/compose-smoke.ps1
      而它们的退出码口径还不一样（③ 用 2 表示**未验证**）。于是"跑了一半"、"本机没 docker"
      都能被读成"看起来没事"：release.ps1 全链路里烟测返回 2 只打一行 WARN 就继续，
      最后仍打印「发布自检通过」—— 那正是本入口要堵的假绿。

    本脚本**不复制**任何判据，只做「调度 + 汇总」：
      · 三项检查各自调用上面那三个脚本（判据仍只有一份，改判据只改一处）；
      · 退出码 → PASS / FAIL / UNVERIFIED 的翻译只有一份（scripts/lib/gate_verdict.ps1）；
      · 汇总规则：任一 FAIL ⇒ 1；否则任一 UNVERIFIED ⇒ 2（未达成，不是通过）；全 PASS ⇒ 0。

    ★ 两种「通过」的区别（这是本入口存在的理由）：
        退出码 0 = 三项都真跑过且都通过。
        退出码 2 = 有项**没测**（没 docker / -SkipSmoke / 缺前置）⇒ **不能发布**，但也不是"已失败"。
      脚本最后一行永远写清是「验收通过」还是「验收未达成」，不会用 WARN 混过去。

    ★ 与 scripts/release.ps1 的分工：
        release.ps1 -VerifyOnly  开发期快速检查（秒级，只比产物/清单）—— 行为不变，保留。
        release.ps1（全链路）     构建镜像 + 运行时 /console 200 断言 —— 需要 docker 的发布自检。
        release-gate.ps1          正式验收门 —— 发版前跑这个；它包含上面第 ②③ 项的判据。

.PARAMETER DockerExe
    透传给 compose 冒烟的 docker 命令前缀（默认 'docker'）。本机 docker 在 WSL 里时：
        -DockerExe 'wsl -e sudo -E docker' -ProbeExe 'wsl -e curl'

.PARAMETER ProbeExe
    透传给 compose 冒烟的 HTTP 探测命令（默认 'curl'）。必须与 docker **同侧**：
    docker 在 WSL 里时给 `wsl -e curl`，否则探测的是 Windows 侧、永远连不上 WSL 里的端口。

.PARAMETER DockerContextPath
    透传给 compose 冒烟的 compose project-directory（构建上下文所在目录）。
    docker 在 WSL 里时，Windows 形态（`E:\…\mindcraft`）会自动翻成 `/mnt/e/…/mindcraft`；
    你也可以直接给已经是 `/mnt/…` 的形态。不传 ⇒ compose 按自己的文件位置推断（默认行为不变）。

.PARAMETER SkipSmoke
    不跑 compose 冒烟。注意：**跳过不等于通过** —— 该项记为 UNVERIFIED，整体退出码为 2。
    只在"我在别处已经跑过烟测、这里只要组合+产物"的场合用，并且你要能自己交代那次烟测。

.PARAMETER LogDir
    子检查的完整输出落盘目录（默认 <repo>/data/tmp/gate）。失败时先看这里的日志。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release-gate.ps1
    正式验收：三项都跑。退出码 0 才能发版。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release-gate.ps1 -DockerExe 'wsl -e sudo docker' -ProbeExe 'wsl -e curl'
    本机只有 WSL 里的 docker 时（docker 需要 sudo、探测要在 WSL 侧发）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release-gate.ps1 -DockerExe 'wsl -e sudo docker' -ProbeExe 'wsl -e curl' -DockerContextPath 'E:\我的世界ai\mindcraft'
    同上，并显式钉住 compose 的 project-directory（Windows 路径会自动翻成 /mnt/e/…）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/release-gate.ps1 -SkipSmoke
    只验组合 + 产物；烟测记为未验证 ⇒ 整体退出码 2（明确告诉你"还不能发布"）。

.NOTES
    退出码：0 = 三项全通过；1 = 有项失败；2 = 有项未验证（未达成，不得当成通过）。
#>
[CmdletBinding()]
param(
    [string]$DockerExe = 'docker',
    [string]$ProbeExe = 'curl',
    [string]$DockerContextPath = '',
    [string]$LogDir = '',
    [switch]$SkipSmoke
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$LibDir = Join-Path $PSScriptRoot 'lib'
$VerdictLib = Join-Path $LibDir 'gate_verdict.ps1'
if (-not (Test-Path -LiteralPath $VerdictLib)) {
    Write-Host ("  FATAL 缺少 {0} —— 验收门不完整（这个文件是入库的）" -f $VerdictLib) -ForegroundColor Red
    exit 1
}
. $VerdictLib

if (-not $LogDir) { $LogDir = Join-Path $RepoRoot 'data/tmp/gate' }
if (-not (Test-Path -LiteralPath $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
$RunStamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
$RunLogDir = Join-Path $LogDir ('gate-' + $RunStamp)
New-Item -ItemType Directory -Path $RunLogDir -Force | Out-Null

# 用**当前**这个 PowerShell 可执行文件去跑子脚本（PS 5.1 环境别换成 pwsh；仓库里那份示例就是这么写的）
$PsExe = (Get-Process -Id $PID).Path
if (-not $PsExe) { $PsExe = 'powershell.exe' }

function Write-Head {
    param([string]$Message)
    Write-Host ''
    Write-Host ('=' * 78) -ForegroundColor DarkGray
    Write-Host $Message -ForegroundColor Cyan
    Write-Host ('=' * 78) -ForegroundColor DarkGray
}

function Write-CheckLine {
    param([string]$Status, [string]$Name, [string]$Detail = '')
    $color = switch ($Status) { 'PASS' { 'Green' } 'FAIL' { 'Red' } default { 'Yellow' } }
    $pad = $Status.PadRight(10)
    Write-Host ("  {0} {1} {2}" -f $pad, $Name, $(if ($Detail) { "—— $Detail" } else { '' })) -ForegroundColor $color
}

function Invoke-GateChild {
    <#
    .SYNOPSIS
        跑一个子脚本，返回 @{ Code; Output; Seconds; LogPath }。不抛（成败看退出码）。
    #>
    param(
        [Parameter(Mandatory)][string]$Label,
        [Parameter(Mandatory)][string]$ScriptPath,
        [string[]]$Arguments = @(),
        [switch]$UseNode
    )

    if (-not (Test-Path -LiteralPath $ScriptPath)) {
        return [pscustomobject]@{
            Code = 127; Output = ("脚本不存在：{0}" -f $ScriptPath); Seconds = 0
            LogPath = ''; StartFailed = $true
        }
    }

    $logPath = Join-Path $RunLogDir ($Label + '.log')
    $exe = $(if ($UseNode) { 'node' } else { $PsExe })
    $argv = @()
    if (-not $UseNode) { $argv += @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $ScriptPath) }
    else { $argv += @($ScriptPath) }
    $argv += $Arguments

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $prevEap = $ErrorActionPreference
    # 原生命令/子进程把 stderr 写成 ErrorRecord 在 PS 5.1 上会终止脚本（EAP=Stop）；
    # 成败一律只看退出码，这里临时降级（与 release.ps1 / compose-smoke.ps1 同口径）。
    $ErrorActionPreference = 'Continue'
    try {
        $out = @(& $exe @argv 2>&1 | ForEach-Object { "$_" })
        $code = $LASTEXITCODE
    }
    catch {
        $out = @(("执行失败：" + $_.Exception.Message))
        $code = 126
    }
    finally {
        $ErrorActionPreference = $prevEap
        $sw.Stop()
    }

    $text = ($out -join "`n")
    try { Set-Content -LiteralPath $logPath -Value $text -Encoding UTF8 } catch { }

    return [pscustomobject]@{
        Code = [int]$code; Output = $text; Seconds = [math]::Round($sw.Elapsed.TotalSeconds, 1)
        LogPath = $logPath; StartFailed = $false
    }
}

function Get-KeyLines {
    <# 从子脚本输出里挑「说人话的结论行」，用于 Detail（没有就退化成末 2 行）。 #>
    param([string]$Text, [int]$Count = 2)
    if (-not $Text) { return '' }
    $lines = @($Text -split "`r?`n" | Where-Object { $_.Trim() })
    $hits = @($lines | Where-Object { $_ -match '(FAIL|SKIP|未验证|失败|不一致|脏|dirty|未提交|ERROR)' })
    $pick = if ($hits.Count -gt 0) { @($hits | Select-Object -Last $Count) } else { @($lines | Select-Object -Last $Count) }
    return (($pick | ForEach-Object { ($_ -replace '\s+', ' ').Trim() }) -join ' ⏎ ')
}

# ══════════════════════════════════════════════════════════════════
Write-Head '正式发版验收门（双仓组合 + 产物清单 + 启动冒烟）'
Write-Host ("  仓库根    : {0}" -f $RepoRoot)
Write-Host ("  模式      : {0}" -f $(if ($SkipSmoke) { '**跳过烟测**（该记未验证，不是通过）' } else { '三项全跑' }))
Write-Host ("  docker 前缀: {0}    探测命令: {1}" -f $DockerExe, $ProbeExe)
Write-Host ("  project-dir: {0}" -f $(if ($DockerContextPath) { $DockerContextPath + ' → ' + (ConvertTo-GateDockerPath -Path $DockerContextPath -DockerExe $DockerExe) } else { '(未指定：由 compose 按文件位置推断)' }))
Write-Host ("  日志目录  : {0}" -f $RunLogDir)

$checks = New-Object System.Collections.Generic.List[object]

# ──────────────────────────────────────────────────────────────
# ① 双仓组合锁：两仓 HEAD 必须与 compat.lock.json 一致，且工作树必须干净
#    （锁绑定的是提交，不是工作树字节 —— 脏树时这条必须红，不许放宽）
# ──────────────────────────────────────────────────────────────
Write-Head '[1/3] 双仓组合锁（node scripts/compat-lock.mjs --verify）'
$compatScript = Join-Path $PSScriptRoot 'compat-lock.mjs'
$r1 = Invoke-GateChild -Label 'compat-lock' -ScriptPath $compatScript -Arguments @('--verify') -UseNode
$s1 = ConvertFrom-ChildExitCode -Kind 'compat' -Code $r1.Code
if ($r1.StartFailed) { $s1 = 'FAIL' }
$d1 = ("退出码 {0}，{1} 秒" -f $r1.Code, $r1.Seconds)
$key1 = Get-KeyLines -Text $r1.Output
if ($key1) { $d1 = $d1 + '；' + $key1 }
Write-CheckLine -Status $s1 -Name '双仓组合锁' -Detail $d1
$checks.Add((New-GateCheck -Name '双仓组合锁（compat.lock.json）' -Status $s1 -Detail $d1))

# ──────────────────────────────────────────────────────────────
# ② 产物 ↔ 源码 ↔ 清单：直接复用开发期快速检查（release.ps1 -VerifyOnly），判据不复制
# ──────────────────────────────────────────────────────────────
Write-Head '[2/3] 产物 ↔ 源码 ↔ 清单（scripts/release.ps1 -VerifyOnly）'
$verifyScript = Join-Path $PSScriptRoot 'release.ps1'
$r2 = Invoke-GateChild -Label 'release-verifyonly' -ScriptPath $verifyScript -Arguments @('-VerifyOnly')
$s2 = ConvertFrom-ChildExitCode -Kind 'verifyonly' -Code $r2.Code
if ($r2.StartFailed) { $s2 = 'FAIL' }
$d2 = ("退出码 {0}，{1} 秒" -f $r2.Code, $r2.Seconds)
$key2 = Get-KeyLines -Text $r2.Output
if ($key2) { $d2 = $d2 + '；' + $key2 }
Write-CheckLine -Status $s2 -Name '产物↔源码↔清单' -Detail $d2
$checks.Add((New-GateCheck -Name '产物↔源码↔清单（release.ps1 -VerifyOnly）' -Status $s2 -Detail $d2))

# ──────────────────────────────────────────────────────────────
# ③ compose 启动冒烟：0 通过 / 1 失败 / 2 未验证
#    ★ 未验证在这里**必须**保持为 UNVERIFIED，绝不折算成 PASS
# ──────────────────────────────────────────────────────────────
Write-Head '[3/3] compose 启动冒烟（scripts/compose-smoke.ps1）'
if ($SkipSmoke) {
    $s3 = 'UNVERIFIED'
    $d3 = '被 -SkipSmoke 跳过 —— 未验证 ≠ 通过（没测不等于测过；要在别处跑过并自己交代那次结果）'
    Write-CheckLine -Status $s3 -Name 'compose 启动冒烟' -Detail $d3
    $checks.Add((New-GateCheck -Name 'compose 启动冒烟（compose-smoke.ps1）' -Status $s3 -Detail $d3))
}
else {
    $smokeScript = Join-Path $PSScriptRoot 'compose-smoke.ps1'
    # 透传：docker 前缀 / 探测命令 / project-directory。
    # ★ 三者都要**真的往下传**：用户传了 -DockerExe 'wsl -e sudo docker' 而门不传，
    #   烟测就会拿 Windows 侧的 'docker'（不存在）→ 报 UNVERIFIED，看起来像"没装 docker"，
    #   而真相是"门把参数吃掉了"。这类"参数被吃"是假绿/假红的常见来源，所以有断言盯着。
    $smokeArgs = @('-DockerExe', $DockerExe, '-ProbeExe', $ProbeExe)
    $ctxForwarded = ''
    if ($DockerContextPath) {
        # Windows 形态 → docker 那一侧的形态（wsl 时才转；纯函数在 gate_verdict.ps1，有单测）
        $ctxForwarded = ConvertTo-GateDockerPath -Path $DockerContextPath -DockerExe $DockerExe
        $smokeArgs += @('-DockerContextPath', $ctxForwarded)
    }
    $r3 = Invoke-GateChild -Label 'compose-smoke' -ScriptPath $smokeScript -Arguments $smokeArgs
    $s3 = ConvertFrom-ChildExitCode -Kind 'composesmoke' -Code $r3.Code
    if ($r3.StartFailed) { $s3 = 'FAIL' }
    $d3 = ("退出码 {0}，{1} 秒" -f $r3.Code, $r3.Seconds)
    if ($ctxForwarded) { $d3 = $d3 + ("；project-directory={0}" -f $ctxForwarded) }
    if ($s3 -eq 'UNVERIFIED') {
        $d3 = $d3 + '；**未验证**（本机无 docker / 前置不满足 / 端口被占）—— 未验证 ≠ 通过'
    }
    $key3 = Get-KeyLines -Text $r3.Output
    if ($key3) { $d3 = $d3 + '；' + $key3 }
    Write-CheckLine -Status $s3 -Name 'compose 启动冒烟' -Detail $d3
    $checks.Add((New-GateCheck -Name 'compose 启动冒烟（compose-smoke.ps1）' -Status $s3 -Detail $d3))
}

# ══════════════════════════════════════════════════════════════════
# 汇总：规则只有一份（gate_verdict.ps1）
# ══════════════════════════════════════════════════════════════════
Write-Head '验收结论'
foreach ($c in $checks) {
    Write-CheckLine -Status $c.Status -Name $c.Name -Detail $c.Detail
}

$verdict = Get-GateVerdict -Checks $checks.ToArray()

Write-Host ''
switch ($verdict.Verdict) {
    'pass' {
        Write-Host ("  {0}" -f $verdict.Headline) -ForegroundColor Green
        Write-Host '  三项都真跑过且都通过 —— 可以发版。' -ForegroundColor Green
    }
    'unverified' {
        Write-Host ("  {0}" -f $verdict.Headline) -ForegroundColor Yellow
        Write-Host '  ⚠ 这是"没测完"，不是"小问题"：补掉未验证项（或在有 docker 的机器上重跑）再发版。' -ForegroundColor Yellow
    }
    default {
        Write-Host ("  {0}" -f $verdict.Headline) -ForegroundColor Red
        Write-Host '  逐条失败项的 Detail 与日志修好后再跑本入口。' -ForegroundColor Red
    }
}
Write-Host ("  子检查完整日志：{0}" -f $RunLogDir) -ForegroundColor DarkGray
Write-Host ''

exit $verdict.ExitCode

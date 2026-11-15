<#
.SYNOPSIS
    注册 / 卸载「每日自动备份」计划任务（用户拍板⑥的兜底路径）。

.DESCRIPTION
    为什么需要它：
      停服后自动备份（主路径）只在"用面板优雅关服"时触发。如果服务端一直开着，
      或者用户直接关窗口，就没有备份。这个计划任务是**兜底**：每天固定时间跑一次冷备。

    ⚠ 两条硬约束（设计时就避坑，不是事后补）：
      1) **不会为了备份去杀服务端**：冷备要求服务端已停（运行期 `session.lock` /
         `region/*.mca` 被独占，热备物理上不可能 —— t7 已实测）。任务发现服务端在跑，
         就**跳过并留痕**（`logs/backup-auto.log` 记"因服务端运行跳过（第 N 次连续跳过）"）。
      2) **本脚本必须由用户显式运行**：绝不自动、静默地改任务计划。

    开关：`config/backup.json`
      · `enabled:false`      ⇒ 任务照跑但**立刻跳过**并记 warn（不用卸载任务）；
      · `onServerStop:false` ⇒ 只是停服不备份，计划任务照常；
      · `dailyAt` / `keep` / `excludeSecrets` 都从这里读（任务命令就是 `backup-world.ps1 -FromConfig`）。

    ⚠ 权限：`Register-ScheduledTask` 在部分环境需要管理员。失败时本脚本**如实报错并退出 1**，
      不会假装成功。

.PARAMETER Uninstall
    删除已注册的任务。

.PARAMETER TaskName
    任务名，默认 `Minecraft-AutoBackup`。

.PARAMETER WhatIf
    只打印将要注册的任务定义，不真正注册。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-backup-task.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\install-backup-task.ps1 -Uninstall

.NOTES
    退出码：0 成功（含"已卸载"/"已存在且一致"）；1 失败（权限/注册错误，会打印原始错误）。
#>
[CmdletBinding()]
param(
    [switch]$Uninstall,
    [string]$TaskName = 'Minecraft-AutoBackup',
        [switch]$WhatIf,
    # R6 #54：Interactive = 重启后未登录就不跑；S4U = 用户不登录也跑（不要密码）。
    [ValidateSet('Interactive', 'S4U')][string]$LogonType = 'Interactive',
    # R6 #54：默认注册后立即跑一次并读 LastTaskResult（-SkipSmokeTest 可跳过）。
    [switch]$SkipSmokeTest
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'lib/backup_config.ps1')

# R6 #54：判定"计划任务真能跑"。★ OPS-10（2026-11-15）重写；★ t13 复核返工（OPS-10 × OPS-17）。
#
# 旧实现的竞态：Start-ScheduledTask 之后每 3 秒轮询，只要 `LastTaskResult -ne 267009`
# 就 break。任务此刻**可能还没真正开始跑**（Task Scheduler 排队中，或上一次运行留下的
# `0` 还挂在 LastTaskResult 上）⇒ 循环提前 break ⇒ 此时 backup-auto.log 尚未新增行
# ⇒ $grew=$false ⇒ 报 "FAIL 冒烟执行未通过" 并 exit 1，尽管任务已注册成功且几秒后真的跑通了。
# 假阴性比假阳性更耗人：用户会去重复注册/卸载，或以为自动备份没配好（其实它是好的）。
#
# 新判据：
#   · 主判据 = **日志真的被写过**（那次运行真的执行了 backup-world.ps1），只认**本次启动之后**的证据；
#   · LastTaskResult 降为附注 + 用于"是否已经跑完"的提前退出（配合 LastRunTime 晚于本次启动）；
#   · 结论分三种，文案不再混：任务没跑起来（超时且日志无新增）/ 跑了但日志有 ERROR /
#     跑了且是按配置跳过（exit 4 等，**不是失败**）。
#
# ★ t13 复核返工（2026-11-15）：第一版判据是「当前行数 > 基线行数」，它与我们在 OPS-17 里
#   给同一个日志加的 1MB 轮转**互相冲突**：轮转会把主文件 Move 成 `backup-auto.log.1`、主文件
#   从 0 行重新开始 ⇒ 新文件行数（小）永远小于旧基线行数（大）⇒ `-gt` 不成立 ⇒ 一次真实成功
#   被判成「任务没启动」。现在判据换成**与轮转无关的证据**（见 Get-BackupLogEvidence /
#   Test-BackupLogAdvanced）：文件身份变化、行数变化、mtime 前移、`.1` 出现/变新，命中任一条
#   就算"写过日志"。**没有**采用"把轮转阈值调大让冒烟期间撞不上"这种回避法。
function Get-BackupLogEvidence {
    <#
      取"这个日志现在长什么样"的一组证据。刻意不用单一维度（行数），因为行数会被轮转重置。
        Exists / Lines / LinesText     ：当前主文件（backup-auto.log）
        LastWriteTicks / CreationTicks ：主文件的"有没有被写"与"是不是同一个文件"（UTC ticks）
        RotatedExists / RotatedTicks   ：轮转出来的 backup-auto.log.1
      永不抛错：读不到就当"不存在"，由调用方按"没证据"处理。
    #>
    param([Parameter(Mandatory = $true)][string]$LogPath)

    $e = [pscustomobject]@{
        Exists         = $false
        Lines          = 0
        LinesText      = @()
        LastWriteTicks = [int64]0
        CreationTicks  = [int64]0
        RotatedExists  = $false
        RotatedTicks   = [int64]0
    }
    if (Test-Path -LiteralPath $LogPath) {
        try {
            $fi = Get-Item -LiteralPath $LogPath -ErrorAction Stop
            $e.Exists = $true
            $e.LastWriteTicks = [int64]$fi.LastWriteTimeUtc.Ticks
            $e.CreationTicks = [int64]$fi.CreationTimeUtc.Ticks
            $e.LinesText = @(Get-Content -LiteralPath $LogPath -ErrorAction SilentlyContinue)
            $e.Lines = [int]$e.LinesText.Count
        }
        catch { $e.Exists = $false }
    }
    $rotated = "$LogPath.1"
    if (Test-Path -LiteralPath $rotated) {
        try {
            $ri = Get-Item -LiteralPath $rotated -ErrorAction Stop
            $e.RotatedExists = $true
            $e.RotatedTicks = [int64]$ri.LastWriteTimeUtc.Ticks
        }
        catch { }
    }
    return $e
}

function Test-BackupLogAdvanced {
    <#
      「这份日志在基线之后被写过吗？」—— 返回 @{ Advanced; Why; NewLines }，永不抛错。
      判定顺序（任何一条命中就算"有新增"）：
        ① 基线没有、现在有            ⇒ 文件是冒烟期间创建的
        ② 文件身份（CreationTicks）变了 ⇒ 被轮转/重建 ⇒ 行数从 0 重算，**不能比行数**
        ③ 行数变多                    ⇒ 有新增（新内容 = 多出来的那几行）
        ④ 主文件 mtime 前移            ⇒ 有写入（兜住"轮转后只写 1 行、行数恰好不增"）
        ⑤ `.1` 出现或变新              ⇒ 轮转发生过
      注意 ④/⑤ 只证明"被写过"，读不到新增行时 NewLines 为空 —— 调用方按"有证据但无内容"处理，
      不要反过来把它当成"没跑"。
    #>
    param(
        [Parameter(Mandatory = $true)]$Baseline,
        [Parameter(Mandatory = $true)]$Current
    )
    $r = [pscustomobject]@{ Advanced = $false; Why = ''; NewLines = @() }

    if (-not $Baseline.Exists -and $Current.Exists) {
        $r.Advanced = $true; $r.Why = '基线时没有日志文件，现在有了'
        $r.NewLines = @($Current.LinesText)
        return $r
    }
    if (-not $Current.Exists) {
        $r.Why = '日志文件不存在（读不到）'
        return $r
    }

    # ② 身份变了 = 被轮转/重建：这是 OPS-17 轮转的**必然后果**，必须判"有新增"
    if ($Baseline.Exists -and $Current.CreationTicks -ne $Baseline.CreationTicks) {
        $r.Advanced = $true
        $r.Why = '主日志被轮转/重建（文件身份变化）'
        $r.NewLines = @($Current.LinesText)
        return $r
    }

    # ③ 行数变多：正常情况（不需要轮转）
    if ($Current.Lines -gt $Baseline.Lines) {
        $r.Advanced = $true
        $r.Why = ("行数 {0}→{1}" -f $Baseline.Lines, $Current.Lines)
        $grown = New-Object System.Collections.Generic.List[string]
        for ($i = [int]$Baseline.Lines; $i -lt [int]$Current.Lines; $i++) { $grown.Add([string]$Current.LinesText[$i]) }
        $r.NewLines = $grown.ToArray()
        return $r
    }

    # ④ mtime 前移：有写入，但行数没涨（读不到新增行）
    if ($Current.LastWriteTicks -gt $Baseline.LastWriteTicks) {
        $r.Advanced = $true
        $r.Why = '主日志 mtime 前移（有写入，但行数未增）'
        return $r
    }

    # ⑤ .1 出现/变新：轮转发生过的直接证据（与 ② 互补：万一身份判据在某些文件系统上不敏感）
    $rotAdvanced = ($Current.RotatedExists -and ((-not $Baseline.RotatedExists) -or ($Current.RotatedTicks -gt $Baseline.RotatedTicks)))
    if ($rotAdvanced) {
        $r.Advanced = $true
        $r.Why = 'backup-auto.log.1 出现/被写入（轮转发生过）'
        return $r
    }

    $r.Why = '行数、mtime、.1 都没有变化'
    return $r
}
function Invoke-TaskSmokeTest {
    param([string]$TaskName, [string]$Root, [int]$TimeoutSec = 90)
    $logPath = Join-Path $Root 'logs/backup-auto.log'

    # 基线：一组与轮转无关的证据 + 上次运行时间（只认本次启动之后的）
    $baseline = Get-BackupLogEvidence -LogPath $logPath
    $prevInfo = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
    $prevRunTime = $null
    if ($prevInfo) { try { $prevRunTime = $prevInfo.LastRunTime } catch { $prevRunTime = $null } }

    try { Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop }
    catch { return [pscustomobject]@{ Ok = $false; ExitCode = $null; Detail = ("Start-ScheduledTask 失败：" + $_.Exception.Message) } }

    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    $newLines = @()
    $advanced = $false
    $advancedWhy = ''
    $info = $null
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 3
        # 主判据：日志真的被写过（文件身份/行数/mtime/.1 任一变化）
        $judge = Test-BackupLogAdvanced -Baseline $baseline -Current (Get-BackupLogEvidence -LogPath $logPath)
        if ($judge.Advanced) {
            $advanced = $true
            $advancedWhy = [string]$judge.Why
            $newLines = @($judge.NewLines)
            break
        }
        $probe = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($probe) { $info = $probe }
        # 任务已经跑完（不再是"正在运行"）且这次运行确实晚于本次启动 ⇒ 再给一拍让日志落盘，然后收工
        if ($info -and $info.LastTaskResult -ne 267009) {
            $isThisRun = ($null -eq $prevRunTime) -or ($info.LastRunTime -gt $prevRunTime)
            if ($isThisRun) {
                Start-Sleep -Seconds 2
                $judge2 = Test-BackupLogAdvanced -Baseline $baseline -Current (Get-BackupLogEvidence -LogPath $logPath)
                if ($judge2.Advanced) {
                    $advanced = $true
                    $advancedWhy = [string]$judge2.Why
                    $newLines = @($judge2.NewLines)
                }
                break
            }
            # 是上一次运行的残留结果 ⇒ 不算本次，继续等
        }
    }
    if (-not $info) { $info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue }
    $code = $null
    if ($info) { $code = $info.LastTaskResult }

    if (-not $advanced) {
        $why = $(if ($info) {
                "超时 {0}s 内 logs/backup-auto.log 没有任何变化（行数/mtime/.1 均未动；LastTaskResult={1}）—— 任务可能没被真正启动" -f $TimeoutSec, $code
            } else {
                "超时 {0}s 内既没有日志变化，也读不到任务运行信息" -f $TimeoutSec
            })
        return [pscustomobject]@{ Ok = $false; ExitCode = $code; Detail = ("任务没跑起来：" + $why) }
    }

    $text = ($newLines -join "`n")
    $hasError = ($text -match '\bERROR\b') -or ($text -match '备份失败') -or ($text -match '自动备份异常')
    $hasSkip = ($text -match '\bSKIP\b') -or ($text -match '跳过')
    if ($hasError) {
        $last = @($newLines | Where-Object { $_ -match '\bERROR\b' -or $_ -match '失败' } | Select-Object -Last 1)
        return [pscustomobject]@{
            Ok       = $false
            ExitCode = $code
            Detail   = ("任务跑了但日志里有 ERROR（LastTaskResult={0}）：{1}" -f $code, ($last -join ' '))
        }
    }
    # 有写入证据但读不到新增行（例如恰好轮转、或只 touch 了一下）—— 既不是失败，也不假装有内容
    $detail = ("logs/backup-auto.log 有新增（{0}；读到 {1} 行新内容；LastTaskResult={2}）" -f $advancedWhy, $newLines.Count, $code)
    if ($hasSkip) { $detail += '；内容=按配置跳过（这是预期行为，不是失败）' }
    return [pscustomobject]@{ Ok = $true; ExitCode = $code; Detail = $detail }
}

function Write-Step([string]$m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Write-Info([string]$m) { Write-Host "    $m" -ForegroundColor DarkGray }

$cfg = Get-BackupConfig -Root $root

# ── 卸载 ────────────────────────────────────────────────────────────
if ($Uninstall) {
    Write-Step "卸载计划任务：$TaskName"
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $existing) {
        Write-Host "    任务不存在（无需卸载）" -ForegroundColor DarkGray
        exit 0
    }
    try {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
        Write-Host "    已删除：$TaskName" -ForegroundColor Green
        Write-BackupAutoLog -Root $root -Level 'INFO' -Message "已卸载计划任务 $TaskName"
        exit 0
    } catch {
        Write-Host "FAIL 删除失败：$($_.Exception.Message)" -ForegroundColor Red
        Write-Host "     若提示权限不足，请用管理员 PowerShell 重跑本脚本 -Uninstall" -ForegroundColor Yellow
        exit 1
    }
}

# ── 安装 ────────────────────────────────────────────────────────────
Write-Step "注册每日自动备份：$TaskName"
Write-Info ("配置：enabled={0} onServerStop={1} dailyAt={2} keep={3} excludeSecrets={4}" -f `
        $cfg.enabled, $cfg.onServerStop, $cfg.dailyAt, $cfg.keep, $cfg.excludeSecrets)
Write-Info ("配置来源：{0}" -f $cfg.configPath)
foreach ($w in $cfg.warnings) { Write-Host "WARN $w" -ForegroundColor Yellow }

if (-not $cfg.enabled) {
    Write-Host '    注意：config/backup.json 里 enabled=false —— 任务仍会注册，但每天执行时会立刻跳过并记 warn。' -ForegroundColor Yellow
    Write-Host '          想彻底不跑，请用 -Uninstall。' -ForegroundColor Yellow
}

$backupScript = Join-Path $root 'scripts\backup-world.ps1'
if (-not (Test-Path -LiteralPath $backupScript)) {
    Write-Host "FAIL 找不到 $backupScript" -ForegroundColor Red
    exit 1
}

$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$argStr = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -FromConfig' -f $backupScript

# 解析 dailyAt → Trigger
$parts = $cfg.dailyAt.Split(':')
$hour = [int]$parts[0]; $minute = [int]$parts[1]
$at = (Get-Date).Date.AddHours($hour).AddMinutes($minute)

$action = New-ScheduledTaskAction -Execute $psExe -Argument $argStr -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -Daily -At $at
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable `
    -DontStopIfGoingOnBatteries -AllowStartIfOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Hours 2) `
    -MultipleInstances IgnoreNew
# 当前用户、交互式登录时运行：不需要存密码，也不会因为"未登录"而静默失败于凭据
# R6 #54：默认 Interactive（不需要存密码）；-LogonType S4U 用于"重启后未登录也要跑"。
# ★ OPS-15（2026-11-15）：principal 的 UserId 不能再用 `%USERDOMAIN%\%USERNAME%`。
#   微软账户登录（USERDOMAIN 可能是 MicrosoftAccount）、Entra/Azure AD 加入的设备、
#   USERDOMAIN 与本地 SAM 不一致时，拼出来的字符串**不是可解析的账户名**，
#   Register-ScheduledTask 抛出的错误文本与真实原因无关 ⇒ 用户被引导去"以管理员身份运行"，
#   而管理员也没用。WindowsIdentity::GetCurrent().Name 总能给出可解析的身份
#   （本仓 harden-credentials-acl.ps1:43 早就这么做了）。失败时把算出的 UserId 打印出来。
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
Write-Info ("principal UserId：{0}（来源：WindowsIdentity::GetCurrent().Name；LogonType={1}）" -f $currentUser, $LogonType)
$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType $LogonType -RunLevel Limited

Write-Info "动作：$psExe $argStr"
Write-Info ("触发：每天 {0}；工作目录：{1}" -f $cfg.dailyAt, $root)

if ($WhatIf) {
    Write-Host '    -WhatIf：只打印定义，不注册' -ForegroundColor DarkGray
    exit 0
}

$existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existing) {
    Write-Info "任务已存在 → 覆盖更新定义"
}

try {
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
        -Settings $settings -Principal $principal -Force -ErrorAction Stop | Out-Null
} catch {
    Write-Host "FAIL 注册失败：$($_.Exception.Message)" -ForegroundColor Red
    Write-Host ("     principal UserId = {0}（LogonType={1}）—— 排障先看这个身份是否可解析" -f $currentUser, $LogonType) -ForegroundColor Yellow
    Write-Host "     常见原因：当前会话没有注册计划任务的权限（需要管理员），或任务名被占用/被策略禁止。" -ForegroundColor Yellow
    Write-Host "     可尝试：右键『以管理员身份运行』PowerShell 后重跑本脚本。" -ForegroundColor Yellow
    Write-BackupAutoLog -Root $root -Level 'ERROR' -Message ("计划任务注册失败（UserId={0}）：{1}" -f $currentUser, $_.Exception.Message)
    exit 1
}

# 回读校验：不信任"注册没报错"，必须能查到
$check = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if (-not $check) {
    Write-Host 'FAIL 注册后查不到任务（注册可能没生效）' -ForegroundColor Red
    exit 1
}
$info = Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue
Write-Host "    已注册：$TaskName" -ForegroundColor Green
Write-Host ("    状态={0}  下次运行={1}" -f $check.State, $(if ($info) { $info.NextRunTime } else { '(未知)' }))
Write-Host ("    触发器={0}" -f (($check.Triggers | ForEach-Object { $_.StartBoundary }) -join ', '))
Write-Host ''
Write-Host '说明：' -ForegroundColor DarkGray
Write-Host '  · 任务只在**服务端已停**时真正备份；发现服务端在跑会跳过并写 logs/backup-auto.log'
Write-Host '  · 关掉自动备份：把 config/backup.json 的 enabled 改成 false（任务会自动跳过），或本脚本 -Uninstall 彻底删掉'
Write-BackupAutoLog -Root $root -Level 'INFO' -Message ("已注册计划任务 {0}（每日 {1}，keep={2}）" -f $TaskName, $cfg.dailyAt, $cfg.keep)

# R6 #54：注册成功 != 真能跑。立即跑一次并读 LastTaskResult。
if (-not $SkipSmokeTest) {
    $smoke = Invoke-TaskSmokeTest -TaskName $TaskName -Root $root
    if (-not $smoke.Ok) {
        Write-Host ("FAIL 冒烟执行未通过：{0}" -f $smoke.Detail) -ForegroundColor Red
        Write-Host '     任务注册成功，但没有证据表明它能真的备份。' -ForegroundColor Yellow
        Write-BackupAutoLog -Root $root -Level 'ERROR' -Message ("计划任务冒烟失败：{0}" -f $smoke.Detail)
        exit 1
    }
    Write-Host ("    冒烟通过：LastTaskResult={0}；{1}" -f $smoke.ExitCode, $smoke.Detail) -ForegroundColor Green
    Write-BackupAutoLog -Root $root -Level 'INFO' -Message ("计划任务冒烟通过（LastTaskResult={0}）" -f $smoke.ExitCode)
}
exit 0

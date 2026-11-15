<#
.SYNOPSIS
    自动备份的配置读取 + 统一日志（backup-world / stop-panel / install-backup-task 共用）。

.DESCRIPTION
    为什么要有这个文件（用户拍板⑥：地图备份做成开关、默认开启）：
      自动备份有两个触发点 —— ①停服后（主路径）②每日计划任务（兜底）。
      两处都要问同一件事："开没开？keep 多少？要不要排除口令？" 如果各写一份，
      迟早漂移成两套语义（本项目的老毛病）。所以配置读取与日志只留这一份。

    配置：`config/backup.json`
        {
          "enabled": true,          # 总开关（false ⇒ 停服不备、计划任务也跳过）
          "onServerStop": true,     # 停服后自动备份（主路径）
          "dailyAt": "04:30",       # 每日计划任务时间（install-backup-task.ps1 用）
          "keep": 7,                # 保留最近几份
          "excludeSecrets": true    # 备份里是否排除 server.properties（含 RCON 口令）
        }

    设计原则：
      · 文件缺失/损坏/字段非法 ⇒ **退回默认值并记 warning**，绝不让"配置坏了"变成"备份悄悄停了"；
      · 默认值就是用户拍板的那套：enabled=true, onServerStop=true, dailyAt=04:30, keep=7, excludeSecrets=true；
      · 自动备份的每一次尝试（成功/失败/跳过/因服务端运行跳过）都追加一行到 `logs/backup-auto.log` —— 
        用户要能回答"到底备没备、为什么没备"。

.NOTES
    dot-source 使用：`. (Join-Path $PSScriptRoot 'lib/backup_config.ps1')`
#>

# 用户拍板的默认值（config/backup.json 缺失时就是这套）
function Get-BackupConfigDefaults {
    return [ordered]@{
        enabled        = $true
        onServerStop   = $true
        dailyAt        = '04:30'
        keep           = 7
        excludeSecrets = $true
    }
}

# 读配置：永远返回一份完整、可用的配置（附 warnings，不抛错）
function Get-BackupConfig {
    param(
        [string]$Root,
        [string]$ConfigPath
    )
    if (-not $Root) {
        $Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
    }
    if (-not $ConfigPath) { $ConfigPath = Join-Path $Root 'config/backup.json' }

    $cfg = Get-BackupConfigDefaults
    $warnings = New-Object System.Collections.Generic.List[string]
    $fromFile = $false
    # ★ SEC-04：配置里出现"放宽口令脱敏"的请求（excludeSecrets=false）时置位。
    #   调用方（backup-world.ps1）据此**显式失败**，绝不静默按放宽执行。
    $relaxRequested = $false

    if (-not (Test-Path -LiteralPath $ConfigPath)) {
        $warnings.Add("配置文件不存在：$ConfigPath（按默认值：enabled=true, onServerStop=true, dailyAt=04:30, keep=7）")
    } else {
        try {
            $raw = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $fromFile = $true

            if ($null -ne $raw.enabled) {
                if ($raw.enabled -is [bool]) { $cfg.enabled = $raw.enabled }
                else { $warnings.Add("enabled 不是布尔值（$($raw.enabled)）→ 用默认 true") }
            }
            if ($null -ne $raw.onServerStop) {
                if ($raw.onServerStop -is [bool]) { $cfg.onServerStop = $raw.onServerStop }
                else { $warnings.Add("onServerStop 不是布尔值 → 用默认 true") }
            }
            if ($null -ne $raw.dailyAt) {
                $s = [string]$raw.dailyAt
                if ($s -match '^([01]\d|2[0-3]):[0-5]\d$') { $cfg.dailyAt = $s }
                else { $warnings.Add("dailyAt 格式非法（$s，应为 HH:mm）→ 用默认 04:30") }
            }
            # ★ OPS-05（2026-11-15）：`keep: 0` 以前**校验通过**（`-ge 0`），而 backup-world.ps1 的
            #   保留策略写的是 `if ($Keep -gt 0)` ⇒ 0 的真实效果是「**永不清理**」，与用户写下 0 时
            #   的心理预期（"不保留旧的"）正好相反。两者必须选一个并写死：
            #     方案 A（本实现）：0 判为**非法**，1-365 才是合法区间，明确告知"0 不代表不保留"；
            #     方案 B：保留 0 但语义改成"只留本次"——它要显式排除刚建的那份，
            #             一次写漏就会把唯一的回滚材料删掉（fail-open 的风险太大）。
            #   选 A：留着 0 只会继续制造"配置里写着 0、实际永不清理"的假证据；
            #   想只留少份就写 1（语义无歧义、且最坏情况是保留一份而不是删光）。
            if ($null -ne $raw.keep) {
                $k = 0
                if ([int]::TryParse([string]$raw.keep, [ref]$k) -and $k -ge 1 -and $k -le 365) { $cfg.keep = $k }
                elseif ([int]::TryParse([string]$raw.keep, [ref]$k) -and $k -eq 0) {
                    $warnings.Add("keep=0 不被接受（0 **不代表**「不保留旧备份」；旧版本还把它当「永不清理」）→ 用默认 7。想只留最新 1 份请写 keep=1")
                }
                else { $warnings.Add("keep 非法（$($raw.keep)，应为 1-365）→ 用默认 7") }
            }
            if ($null -ne $raw.excludeSecrets) {
                if ($raw.excludeSecrets -is [bool]) {
                    if ($raw.excludeSecrets) {
                        $cfg.excludeSecrets = $true
                    } else {
                        # ★ SEC-04（2026-11-15）：配置文件**只准更严**。
                        #   以前 `excludeSecrets:false` 会被原样接受 ⇒ 任何能写 config/backup.json 的
                        #   本机用户改一行 JSON，下一次自动备份就把**明文 RCON 口令**打进 backups/。
                        #   现在配置里的 false 不生效（按 true 处理），并置位 secretsRelaxRequested，
                        #   让 backup-world.ps1 显式失败 —— "配置想放宽"必须被看见，不能被静默忽略。
                        $cfg.excludeSecrets = $true
                        $relaxRequested = $true
                        $warnings.Add('配置里的 excludeSecrets=false 不被接受（配置文件只允许"更严"的方向：要带明文口令必须命令行显式 -IncludeSecrets）→ 按 true 处理，本次备份会拒绝执行')
                    }
                }
                else { $warnings.Add("excludeSecrets 不是布尔值 → 用默认 true") }
            }
        } catch {
            $warnings.Add("配置解析失败：$($_.Exception.Message) → 全部按默认值")
        }
    }

    return [pscustomobject]@{
        enabled               = [bool]$cfg.enabled
        onServerStop          = [bool]$cfg.onServerStop
        dailyAt               = [string]$cfg.dailyAt
        keep                  = [int]$cfg.keep
        excludeSecrets        = [bool]$cfg.excludeSecrets
        # ★ SEC-04：true ⇒ 配置文件请求过"明文口令"，调用方必须拒绝执行（只认命令行 -IncludeSecrets）
        secretsRelaxRequested = [bool]$relaxRequested
        configPath            = $ConfigPath
        fromFile              = $fromFile
        warnings              = $warnings
    }
}

# 自动备份专用日志（用户要能回答"到底备没备、为什么没备"）
function Get-BackupLogPath {
    param([string]$Root)
    if (-not $Root) { $Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot) }
    return (Join-Path $Root 'logs/backup-auto.log')
}

function Write-BackupAutoLog {
    param(
        [string]$Root,
        [Parameter(Mandatory = $true)][string]$Message,
        [ValidateSet('INFO', 'WARN', 'ERROR', 'SKIP', 'OK')][string]$Level = 'INFO'
    )
    $path = Get-BackupLogPath -Root $Root
    $dir = Split-Path -Parent $path
    try {
        if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        # ★ OPS-17（2026-11-15）：这个文件只追加、**没有上限** —— 每日计划任务 + 每次停服都写一行，
        #   而它是"到底备没备"的唯一证据源；Get-ConsecutiveSkipCount / install-backup-task 的冒烟
        #   都要全量读它（`@(Get-Content).Count`），文件越大这些判据越慢。
        #   策略：追加前若已超过 1MB ⇒ 轮转成 `backup-auto.log.1`（只留 1 份），再写新行。
        #   单文件因此封顶约 1MB（含本次写入），历史不会丢，只是一次只留最近两段。
        if (Test-Path -LiteralPath $path) {
            $len = [int64]0
            try { $len = [int64](Get-Item -LiteralPath $path -ErrorAction Stop).Length } catch { $len = 0 }
            if ($len -gt 1MB) {
                $rotated = "$path.1"
                if (Test-Path -LiteralPath $rotated) { Remove-Item -LiteralPath $rotated -Force -ErrorAction SilentlyContinue }
                Move-Item -LiteralPath $path -Destination $rotated -Force -ErrorAction Stop
            }
        }
        $line = ('[{0}] {1,-5} {2}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $Level, $Message)
        Add-Content -LiteralPath $path -Value $line -Encoding UTF8
    } catch {
        # 日志写不进去也不能让备份/停服流程炸掉
        Write-Host "WARN 自动备份日志写入失败：$($_.Exception.Message)" -ForegroundColor Yellow
    }
}

# 统计"连续因服务端运行而跳过"了多少次（用日志尾巴算，避免再加一个状态文件）
function Get-ConsecutiveSkipCount {
    param([string]$Root, [int]$MaxLook = 50)
    $path = Get-BackupLogPath -Root $Root
    if (-not (Test-Path -LiteralPath $path)) { return 0 }
    $lines = @(Get-Content -LiteralPath $path -Tail $MaxLook -ErrorAction SilentlyContinue)
    $n = 0
    for ($i = $lines.Count - 1; $i -ge 0; $i--) {
        if ($lines[$i] -match '因服务端运行跳过') { $n++ } else { break }
    }
    return $n
}

<#
    停服后自动备份 —— stop-panel.ps1 在**确认 java 已退出**之后调用。
    返回 @{ ran; exitCode; skipped; reason; backupDir }，**永不抛错**（停服优先，备份失败不影响关服）。
#>
function Invoke-BackupOnServerStop {
    param(
        [string]$Root,
        [switch]$DryRun
    )
    if (-not $Root) { $Root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot) }

    $result = [pscustomobject]@{
        ran = $false; exitCode = $null; skipped = $false; reason = ''; backupDir = $null
    }

    $cfg = Get-BackupConfig -Root $Root
    foreach ($w in $cfg.warnings) { Write-BackupAutoLog -Root $Root -Level 'WARN' -Message $w }

    if (-not $cfg.enabled) {
        Write-Host '  · 自动备份：已关闭（config/backup.json enabled=false）—— 跳过' -ForegroundColor DarkGray
        Write-BackupAutoLog -Root $Root -Level 'SKIP' -Message '停服后备份跳过：总开关 enabled=false'
        $result.skipped = $true; $result.reason = 'enabled=false'
        return $result
    }
    if (-not $cfg.onServerStop) {
        Write-Host '  · 自动备份：onServerStop=false —— 停服不备份（只走每日计划任务）' -ForegroundColor DarkGray
        Write-BackupAutoLog -Root $Root -Level 'SKIP' -Message '停服后备份跳过：onServerStop=false（交给每日计划任务）'
        $result.skipped = $true; $result.reason = 'onServerStop=false'
        return $result
    }

    if ($DryRun) {
        Write-Host '  · 自动备份：DryRun，不实际执行' -ForegroundColor DarkGray
        $result.skipped = $true; $result.reason = 'dryrun'
        return $result
    }

    $script = Join-Path $Root 'scripts/backup-world.ps1'
    if (-not (Test-Path -LiteralPath $script)) {
        Write-BackupAutoLog -Root $Root -Level 'ERROR' -Message "停服后备份失败：找不到 $script"
        $result.exitCode = -1; $result.reason = 'script missing'
        return $result
    }

    Write-Host ("  · 自动备份：服务端已停，开始冷备（keep={0}，excludeSecrets={1}）" -f $cfg.keep, $cfg.excludeSecrets) -ForegroundColor Cyan
    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $argv = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$script`"", '-FromConfig')
    $result.ran = $true
    try {
        & $psExe @argv
        $code = $LASTEXITCODE
        $result.exitCode = $code
        if ($code -eq 0) {
            Write-BackupAutoLog -Root $Root -Level 'OK' -Message '停服后自动备份成功（见 backups/ 下最新的 world-*）'
            Write-Host '  · 自动备份：完成' -ForegroundColor Green
        } elseif ($code -eq 2) {
            Write-BackupAutoLog -Root $Root -Level 'SKIP' -Message '停服后自动备份跳过：检测到服务端仍在运行（exit 2）'
            Write-Host '  · 自动备份：跳过（检测到服务端仍在运行）' -ForegroundColor Yellow
            $result.skipped = $true; $result.reason = 'server running'
        } elseif ($code -eq 4) {
            # ★ R6 #51（2026-11-11）：backup-world.ps1 用 4 = "总开关关着，本次跳过"。
            #   以前这条会和成功一样落到下面那句 `OK 停服后自动备份成功` ——
            #   "没开备份"在日志里长成了"备份成功"。
            Write-BackupAutoLog -Root $Root -Level 'SKIP' -Message '停服后自动备份跳过：总开关 enabled=false（exit 4，未备份）'
            Write-Host '  · 自动备份：跳过（config/backup.json 的 enabled=false —— 本次没有备份）' -ForegroundColor Yellow
            $result.skipped = $true; $result.reason = 'enabled=false'
        } else {
            Write-BackupAutoLog -Root $Root -Level 'ERROR' -Message "停服后自动备份失败：backup-world.ps1 exit=$code（停服不受影响）"
            Write-Host "  · 自动备份：失败（exit=$code），停服已完成，不受影响" -ForegroundColor Yellow
        }
    } catch {
        $result.exitCode = -1
        Write-BackupAutoLog -Root $Root -Level 'ERROR' -Message "停服后自动备份异常：$($_.Exception.Message)（停服不受影响）"
        Write-Host "  · 自动备份：异常（$($_.Exception.Message)），停服已完成，不受影响" -ForegroundColor Yellow
    }
    return $result
}

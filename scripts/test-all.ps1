#Requires -Version 5.1
<#
.SYNOPSIS
    双仓 + 前端统一本地验证入口。

.DESCRIPTION
    按固定依赖顺序执行根仓回归、兼容锁、mindcraft 完整门禁和 web 测试。
    -DryRun 只做环境预检并打印命令，不执行任何外部测试命令。

    任一步失败会立即停止，后续步骤不再执行，并返回该步的非零退出码。

.PARAMETER DryRun
    只打印各步骤及将要执行的命令，不运行 node/npm 测试。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\test-all.ps1 -DryRun

.EXAMPLE
    pwsh -NoProfile -File .\scripts\test-all.ps1
#>
[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$OnlineAudit
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# $PSScriptRoot 不依赖当前工作目录，脚本从任意 cwd 调用都能定位根仓。
$RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$MindcraftRoot = Join-Path $RepoRoot 'mindcraft'
$WebRoot = Join-Path $RepoRoot 'web'

function Format-CommandLine {
    param(
        [string]$Executable,
        [string[]]$Arguments
    )

    $parts = @($Executable)
    foreach ($argument in $Arguments) {
        if ($argument -match '[\s"]') {
            $escaped = $argument -replace '"', '\"'
            $parts += ('"{0}"' -f $escaped)
        }
        else {
            $parts += $argument
        }
    }
    return ($parts -join ' ')
}

function Invoke-TestStep {
    param(
        [int]$Number,
        [int]$Total,
        [string]$Title,
        [string]$WorkingDirectory,
        [string]$DisplayExecutable,
        [string]$Executable,
        [string[]]$Arguments
    )

    $commandLine = Format-CommandLine -Executable $DisplayExecutable -Arguments $Arguments

    Write-Host ''
    Write-Host ('=' * 78) -ForegroundColor DarkGray
    Write-Host ('[{0}/{1}] {2}' -f $Number, $Total, $Title) -ForegroundColor Cyan
    Write-Host ('目录: {0}' -f $WorkingDirectory)
    Write-Host ('命令: {0}' -f $commandLine)
    Write-Host ('-' * 78) -ForegroundColor DarkGray

    if ($DryRun) {
        Write-Host 'DryRun: 未执行外部命令。' -ForegroundColor Yellow
        Write-Host '退出码: N/A；耗时: 0.00s' -ForegroundColor Yellow
        $script:LastStepExitCode = 0
        return
    }

    $stepTimer = [System.Diagnostics.Stopwatch]::StartNew()
    $exitCode = 1
    $pushedLocation = $false
    $previousErrorActionPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'

    try {
        Push-Location -LiteralPath $WorkingDirectory -ErrorAction Stop
        $pushedLocation = $true

        $LASTEXITCODE = 0
        & $Executable @Arguments
        $nativeSucceeded = $?
        $nativeExitCode = $LASTEXITCODE

        if ($nativeSucceeded) {
            if ($null -eq $nativeExitCode) {
                $exitCode = 0
            }
            else {
                $exitCode = [int]$nativeExitCode
            }
        }
        elseif ($null -ne $nativeExitCode -and $nativeExitCode -ne 0) {
            $exitCode = [int]$nativeExitCode
        }
        else {
            $exitCode = 1
        }
    }
    catch {
        Write-Host ''
        Write-Host ('执行异常: {0}' -f $_.Exception.Message) -ForegroundColor Red
        $exitCode = 1
    }
    finally {
        if ($pushedLocation) {
            try {
                Pop-Location -ErrorAction Stop
            }
            catch {
                Write-Host ('恢复工作目录失败: {0}' -f $_.Exception.Message) -ForegroundColor Red
                if ($exitCode -eq 0) {
                    $exitCode = 1
                }
            }
        }
        $ErrorActionPreference = $previousErrorActionPreference
        $stepTimer.Stop()
    }

    $script:LastStepExitCode = [int]$exitCode
    Write-Host ''
    if ($exitCode -eq 0) {
        Write-Host ('退出码: 0；耗时: {0:N2}s' -f $stepTimer.Elapsed.TotalSeconds) -ForegroundColor Green
    }
    else {
        Write-Host ('退出码: {0}；耗时: {1:N2}s' -f $exitCode, $stepTimer.Elapsed.TotalSeconds) -ForegroundColor Red
    }
}

Write-Host ''
Write-Host '双仓 + 前端统一测试' -ForegroundColor Cyan
Write-Host ('仓库根: {0}' -f $RepoRoot)
if ($DryRun) {
    Write-Host '模式: DryRun（只打印命令，不执行外部测试）' -ForegroundColor Yellow
}
else {
    Write-Host '模式: 完整运行'
}
Write-Host '正在检查运行环境与仓库布局...'

$problems = @()

$nodeCommand = Get-Command -Name 'node' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $nodeCommand) {
    $problems += '缺少 node 命令。请安装 Node.js，并确认 node 已在 PATH 中。'
}

$npmCommand = Get-Command -Name 'npm.cmd' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $npmCommand) {
    $npmCommand = Get-Command -Name 'npm' -ErrorAction SilentlyContinue | Select-Object -First 1
}
if ($null -eq $npmCommand) {
    $problems += '缺少 npm 命令。请安装 Node.js/npm，并确认 npm 已在 PATH 中。'
}

$requiredPaths = @(
    [pscustomobject]@{
        Label = 'mindcraft/package.json'
        Path = (Join-Path $MindcraftRoot 'package.json')
        PathType = 'Leaf'
    },
    [pscustomobject]@{
        Label = 'mindcraft/src'
        Path = (Join-Path $MindcraftRoot 'src')
        PathType = 'Container'
    },
    [pscustomobject]@{
        Label = 'web/package.json'
        Path = (Join-Path $WebRoot 'package.json')
        PathType = 'Leaf'
    }
)

foreach ($required in $requiredPaths) {
    if (-not (Test-Path -LiteralPath $required.Path -PathType $required.PathType)) {
        $problems += ('缺少 {0}（预期位置：{1}）。请确认仓库目录布局完整。' -f $required.Label, $required.Path)
    }
}

if ($problems.Count -gt 0) {
    Write-Host ''
    Write-Host '预检失败，未执行任何测试：' -ForegroundColor Red
    foreach ($problem in $problems) {
        Write-Host ('  - ' + $problem) -ForegroundColor Red
    }
    Write-Host '请修复上述问题后重新运行。' -ForegroundColor Yellow
    exit 1
}

Write-Host '环境预检通过。' -ForegroundColor Green

$steps = @(
    [pscustomobject]@{
        Title = 'Frontend source byte regression'
        WorkingDirectory = $RepoRoot
        DisplayExecutable = 'node'
        Executable = $nodeCommand.Source
        Arguments = @('scripts/tests/source-eol-unit.mjs')
    },
    [pscustomobject]@{
        Title = '根仓 review-regression'
        WorkingDirectory = $RepoRoot
        DisplayExecutable = 'node'
        Executable = $nodeCommand.Source
        Arguments = @('scripts/tests/review-regression.mjs')
    },
    [pscustomobject]@{
        Title = '根仓 ops-regression'
        WorkingDirectory = $RepoRoot
        DisplayExecutable = 'node'
        Executable = $nodeCommand.Source
        Arguments = @('scripts/tests/ops-regression.mjs')
    },
    [pscustomobject]@{
        Title = '根仓 compat-lock-unit'
        WorkingDirectory = $RepoRoot
        DisplayExecutable = 'node'
        Executable = $nodeCommand.Source
        Arguments = @('scripts/tests/compat-lock-unit.mjs')
    },
    [pscustomobject]@{
        Title = '根仓 clone-all lock-tip regression'
        WorkingDirectory = $RepoRoot
        DisplayExecutable = 'node'
        Executable = $nodeCommand.Source
        Arguments = @('scripts/tests/clone-all-lock-tip-unit.mjs')
    },
    [pscustomobject]@{
        Title = '根仓 compat-lock 校验'
        WorkingDirectory = $RepoRoot
        DisplayExecutable = 'node'
        Executable = $nodeCommand.Source
        Arguments = @('scripts/compat-lock.mjs', '--verify')
    },
    [pscustomobject]@{
        Title = 'mindcraft 完整门禁'
        WorkingDirectory = $MindcraftRoot
        DisplayExecutable = 'npm'
        Executable = $npmCommand.Source
        Arguments = @('run', 'gate:full')
    },
    [pscustomobject]@{
        Title = 'Python auxiliary regressions'
        WorkingDirectory = $MindcraftRoot
        DisplayExecutable = 'python'
        Executable = 'python'
        Arguments = @('tools/python_auxiliary_test.py')
    },
    [pscustomobject]@{
        Title = 'web 前端测试'
        WorkingDirectory = $WebRoot
        DisplayExecutable = 'node'
        Executable = $nodeCommand.Source
        Arguments = @('scripts/run-unit.mjs')
    },
    [pscustomobject]@{
        Title = 'web production build'
        WorkingDirectory = $WebRoot
        DisplayExecutable = 'npm'
        Executable = $npmCommand.Source
        Arguments = @('run', 'build')
    }
)

if ($OnlineAudit) {
    $steps += [pscustomobject]@{
        Title = 'Required online dependency audit'
        WorkingDirectory = $MindcraftRoot
        DisplayExecutable = 'npm'
        Executable = $npmCommand.Source
        Arguments = @('run', 'gate:audit')
    }
}

$totalTimer = [System.Diagnostics.Stopwatch]::StartNew()

for ($index = 0; $index -lt $steps.Count; $index++) {
    $stepNumber = $index + 1
    $step = $steps[$index]

    # 不赋值调用，让子进程 stdout/stderr 直接流向当前控制台，保持实时可见。
    Invoke-TestStep `
        -Number $stepNumber `
        -Total $steps.Count `
        -Title $step.Title `
        -WorkingDirectory $step.WorkingDirectory `
        -DisplayExecutable $step.DisplayExecutable `
        -Executable $step.Executable `
        -Arguments $step.Arguments

    if ($DryRun) {
        continue
    }

    if ($script:LastStepExitCode -ne 0) {
        $totalTimer.Stop()
        Write-Host ''
        Write-Host ('失败：第 {0}/{1} 步退出码 {2}，后续步骤未执行。' -f $stepNumber, $steps.Count, $script:LastStepExitCode) -ForegroundColor Red
        Write-Host ('总耗时: {0:N2}s' -f $totalTimer.Elapsed.TotalSeconds) -ForegroundColor Red
        exit $script:LastStepExitCode
    }
}

$totalTimer.Stop()

if ($DryRun) {
    Write-Host ''
    Write-Host ('DryRun 完成：已按顺序打印 {0} 个命令，未执行任何外部测试；总耗时: {1:N2}s' -f $steps.Count, $totalTimer.Elapsed.TotalSeconds) -ForegroundColor Yellow
    exit 0
}

Write-Host ''
Write-Host ('=' * 78) -ForegroundColor DarkGray
Write-Host ('总耗时: {0:N2}s' -f $totalTimer.Elapsed.TotalSeconds) -ForegroundColor Green
Write-Host '全部通过' -ForegroundColor Green
Write-Host ('=' * 78) -ForegroundColor DarkGray
exit 0

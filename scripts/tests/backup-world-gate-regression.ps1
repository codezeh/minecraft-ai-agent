<#
.SYNOPSIS
    世界备份闸门的可重复反向验收（t1/P0，2026-11-20）。

.DESCRIPTION
    为什么要有这个脚本：
      11/19、11/20 两份"成功"的备份 components=[bots, server-config]，三个世界全在 skipped 里
      —— 恢复出来是**空服**，而当时**没有任何断言**会失败。把"缺主世界必须失败"变成一条
      可重复执行的判据，才不会在下一次目录调整/字段改名后再退回假绿灯。

    它断言 5 件事（每条都能独立重复跑）：
      A. 已知坏备份（11/19、11/20）必须被 verify 判 FAIL 且失败原因指向"缺 world 组件"；
      B. 修复后新产的备份必须 PASS（默认自动找最新一份含 world.zip 的备份，可用 -NewBackupDir 指定）；
      C. 闸门①：主世界目录根本不存在 ⇒ backup-world.ps1 非零退出、只打印拒绝原因、
         写 status=failed 的 .partial/manifest.json，且**不动**保留策略（旧备份目录原地不动）；
      D. 闸门②：主世界目录存在但没有 level.dat（同名空壳）⇒ 同样拒绝；
      E. 失败产物本身：对 .partial 目录跑 verify 必须 FAIL（半成品永远不被当成备份）。

.PARAMETER RepoRoot
    仓库根，默认由本脚本位置推出（scripts/tests/ → 上两层）。

.PARAMETER NewBackupDir
    用于 B 的"新备份"目录。不传则在 data/backups 与 data/tmp/t1-evidence/backups 里
    自动挑最新一份含 world.zip 的备份。

.PARAMETER KnownBadBackups
    A 用的已知坏备份（相对仓库根）。**不要删它们** —— 删了这条反向断言就失去证据。

.PARAMETER SkipFixtureGate
    跳过 C/D/E（只做 A/B，速度快）。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\tests\backup-world-gate-regression.ps1

.NOTES
    退出码：0 全部通过；1 有失败项。
    本脚本只读 data/server 与既有备份；C/D 的夹具全部建在 data/tmp 下并在结束时删除。
#>
[CmdletBinding()]
param(
    [string]$RepoRoot,
    [string]$NewBackupDir,
    [string[]]$KnownBadBackups = @(
        'data/backups/world-20261119-043002',
        'data/backups/world-20261120-043002'
    ),
    [switch]$SkipFixtureGate
)

$ErrorActionPreference = 'Stop'
if (-not $RepoRoot) { $RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot) }
$RepoRoot = (Resolve-Path -LiteralPath $RepoRoot).Path
$verifyScript = Join-Path $RepoRoot 'scripts/verify-world-backup.ps1'
$backupScript = Join-Path $RepoRoot 'scripts/backup-world.ps1'
foreach ($f in @($verifyScript, $backupScript)) {
    if (-not (Test-Path -LiteralPath $f)) { throw "缺少脚本：$f" }
}

$script:pass = 0
$script:fail = 0
function Ok([string]$name, [string]$detail = '') { $script:pass++; Write-Host "PASS $name $detail" -ForegroundColor Green }
function Bad([string]$name, [string]$detail = '') { $script:fail++; Write-Host "FAIL $name $detail" -ForegroundColor Red }
function Step([string]$msg) { Write-Host ''; Write-Host "==> $msg" -ForegroundColor Cyan }

function Invoke-PsFile {
    <# 用独立 powershell 进程跑脚本，拿到"退出码 + 合并后的全部输出"。 #>
    param([string]$File, [string[]]$Arguments = @())
    $out = & powershell -NoProfile -ExecutionPolicy Bypass -File $File @Arguments 2>&1
    $code = $LASTEXITCODE
    $text = ($out | Out-String) -replace "`r", ''
    return [pscustomobject]@{ Code = $code; Text = $text }
}

Write-Host "仓库：$RepoRoot"

# ══ A) 已知坏备份必须被判失败 ═══════════════════════════════════════
Step 'A) 反向断言：缺 world 组件的旧备份必须 FAIL'
foreach ($rel in $KnownBadBackups) {
    $dir = if ([System.IO.Path]::IsPathRooted($rel)) { $rel } else { Join-Path $RepoRoot $rel }
    $name = Split-Path -Leaf $dir
    if (-not (Test-Path -LiteralPath $dir)) {
        Bad "已知坏备份存在：$name" '目录不存在 —— 这条反向断言的证据被删了，必须保留'
        continue
    }
    $r = Invoke-PsFile -File $verifyScript -Arguments @('-BackupDir', $dir)
    if ($r.Code -ne 0) { Ok "verify 判失败：$name" "exit=$($r.Code)" }
    else { Bad "verify 判失败：$name" 'exit=0 —— 缺主世界的备份被判成了合格品（假绿灯回来了）' }
    if ($r.Text -match '备份含 world 组件') { Ok "失败原因指向缺 world 组件：$name" }
    else { Bad "失败原因指向缺 world 组件：$name" '输出里没有"备份含 world 组件"这条 FAIL' }
    if ($r.Text -match 'ALL PASS') { Bad "失败备份不打印 ALL PASS：$name" '输出里同时出现 ALL PASS' }
    else { Ok "失败备份不打印 ALL PASS：$name" }
}

# ══ B) 修复后的新备份必须通过 ═══════════════════════════════════════
Step 'B) 正向断言：修复后新产的备份必须 PASS'
if (-not $NewBackupDir) {
    $searchRoots = @(
        (Join-Path $RepoRoot 'data/backups'),
        (Join-Path $RepoRoot 'data/tmp/t1-evidence/backups')
    ) | Where-Object { Test-Path -LiteralPath $_ }
    $cand = @()
    foreach ($sr in $searchRoots) {
        $cand += @(Get-ChildItem -LiteralPath $sr -Directory -Filter 'world-*' -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -notlike '*.partial' -and (Test-Path -LiteralPath (Join-Path $_.FullName 'world.zip')) })
    }
    $newest = @($cand | Sort-Object LastWriteTime -Descending)
    if ($newest.Count -gt 0) { $NewBackupDir = $newest[0].FullName }
}
if (-not $NewBackupDir) {
    Bad '找到一份修复后的新备份' '没找到含 world.zip 的备份 —— 先跑一次冷备：powershell -File scripts/backup-world.ps1'
} else {
    $name = Split-Path -Leaf $NewBackupDir
    Write-Host "   使用：$NewBackupDir" -ForegroundColor DarkGray
    $r = Invoke-PsFile -File $verifyScript -Arguments @('-BackupDir', $NewBackupDir)
    if ($r.Code -eq 0) { Ok "verify 通过：$name" 'exit=0' } else { Bad "verify 通过：$name" "exit=$($r.Code)（输出尾部：$((($r.Text -split "`n") | Select-Object -Last 3) -join ' / '))" }
    if ($r.Text -match 'ALL PASS') { Ok "verify 输出 ALL PASS：$name" }
    else { Bad "verify 输出 ALL PASS：$name" '没有 ALL PASS 字样' }

    $mfPath = Join-Path $NewBackupDir 'manifest.json'
    if (Test-Path -LiteralPath $mfPath) {
        $m = Get-Content -LiteralPath $mfPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($m.status -eq 'ok') { Ok "新备份 manifest.status=ok：$name" } else { Bad "新备份 manifest.status=ok：$name" "status=$($m.status)" }
        $dims = @($m.worldDimensions)
        if ($dims.Count -ge 3) { Ok "新备份记录了三维度：$name" (($dims | ForEach-Object { "$($_.name)=$(if ($_.included) { 'in' } else { 'out' })" }) -join ',') }
        else { Bad "新备份记录了三维度：$name" "worldDimensions 只有 $($dims.Count) 条" }
        $absent = @($dims | Where-Object { $_.included -ne $true } | ForEach-Object { $_.name })
        if ($absent.Count -eq 0) { Ok "三个维度都进包了：$name" } else { Bad "三个维度都进包了：$name" "未进包：$($absent -join ',')" }
        if ($m.worldGate -and $m.worldGate.ok -eq $true) { Ok "新备份 worldGate.ok=true：$name" } else { Bad "新备份 worldGate.ok=true：$name" 'manifest 缺 worldGate.ok=true' }
        foreach ($d in $dims) {
            if ($d.absolute) { Ok "维度 $($d.name) 记录了解析到的绝对路径" $d.absolute } else { Bad "维度 $($d.name) 记录了解析到的绝对路径" 'manifest 缺 absolute' }
        }
    } else {
        Bad "新备份有 manifest.json：$name" '缺 manifest'
    }
}

# ══ C/D/E) 硬闸门本身：夹具证明"没世界就不产出备份" ═════════════════
if ($SkipFixtureGate) {
    Step 'C/D/E) 已跳过（-SkipFixtureGate）'
} else {
    function New-GateFixture {
        param([string]$Tag, [switch]$WithWorldNoLevelDat)
        $fix = Join-Path (Join-Path $RepoRoot 'data/tmp') ('t1-gate-' + $Tag + '-' + (Get-Date -Format 'HHmmss'))
        New-Item -ItemType Directory -Force -Path (Join-Path $fix 'server/config') | Out-Null
        Set-Content -LiteralPath (Join-Path $fix 'server/server.properties') -Value 'enable-rcon=false' -Encoding ASCII
        Set-Content -LiteralPath (Join-Path $fix 'server/config/backup.yml') -Value 'keep: 1' -Encoding ASCII
        $bk = Join-Path $fix 'backups'
        New-Item -ItemType Directory -Force -Path $bk | Out-Null
        # 两份"旧备份"种子：Keep=1 ⇒ 如果保留策略被误执行，最老的那份会被删 —— 这就是判据
        foreach ($seed in @('world-20260101-000000', 'world-20260102-000000')) {
            $d = Join-Path $bk $seed
            New-Item -ItemType Directory -Force -Path $d | Out-Null
            Set-Content -LiteralPath (Join-Path $d 'manifest.json') -Value '{"schemaVersion":3,"status":"ok","components":["bots","world"]}' -Encoding ASCII
            Set-Content -LiteralPath (Join-Path $d 'bots.zip') -Value 'seed' -Encoding ASCII
        }
        if ($WithWorldNoLevelDat) {
            New-Item -ItemType Directory -Force -Path (Join-Path $fix 'server/world') | Out-Null
            Set-Content -LiteralPath (Join-Path $fix 'server/world/dummy.txt') -Value 'this is not a world' -Encoding ASCII
        }
        return $fix
    }

    function Test-GateRefusal {
        param(
            [string]$CaseName,
            [string]$Fix,
            [string]$ExpectPattern        # 拒绝理由里必须出现的关键词
        )
        Step "闸门：$CaseName"
        $env:MINDCRAFT_DATA_ROOT = $Fix
        try {
            # Keep=1 + 两份种子 ⇒ 只要保留策略被执行，就会删掉最老那份
            $r = Invoke-PsFile -File $backupScript -Arguments @('-Keep', '1')
        } finally {
            Remove-Item Env:MINDCRAFT_DATA_ROOT -ErrorAction SilentlyContinue
        }

        if ($r.Code -ne 0) { Ok "[$CaseName] 非零退出" "exit=$($r.Code)" }
        else { Bad "[$CaseName] 非零退出" 'exit=0 —— 没世界也报告成功了' }
        if ($r.Code -eq 1) { Ok "[$CaseName] 失败码是 1（不是 2/3/4）" } else { Bad "[$CaseName] 失败码是 1（不是 2/3/4）" "exit=$($r.Code)" }
        if ($r.Text -match '闸门拒绝') { Ok "[$CaseName] 输出说明是闸门拒绝" } else { Bad "[$CaseName] 输出说明是闸门拒绝" '输出里没有"闸门拒绝"' }
        if ($r.Text -match $ExpectPattern) { Ok "[$CaseName] 拒绝理由含『$ExpectPattern』" } else { Bad "[$CaseName] 拒绝理由含『$ExpectPattern』" '理由不对/缺失' }
        foreach ($word in @('完成：', 'ALL PASS', '自动备份成功')) {
            if ($r.Text -match [regex]::Escape($word)) { Bad "[$CaseName] 没有成功字样（$word）" '失败路径打印了成功字样' }
            else { Ok "[$CaseName] 没有成功字样（$word）" }
        }

        $bk = Join-Path $Fix 'backups'
        $partials = @(Get-ChildItem -LiteralPath $bk -Directory -Filter '*.partial' -ErrorAction SilentlyContinue)
        if ($partials.Count -ge 1) { Ok "[$CaseName] 留下了 .partial 目录（失败记录）" $partials[0].Name }
        else { Bad "[$CaseName] 留下了 .partial 目录（失败记录）" '没有 .partial：失败原因在磁盘上没留痕' }

        $finals = @(Get-ChildItem -LiteralPath $bk -Directory -Filter 'world-*' -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -notlike '*.partial' -and $_.Name -notin @('world-20260101-000000', 'world-20260102-000000') })
        if ($finals.Count -eq 0) { Ok "[$CaseName] 没有产出伪造的备份目录" } else { Bad "[$CaseName] 没有产出伪造的备份目录" (($finals | ForEach-Object { $_.Name }) -join ',') }

        foreach ($seed in @('world-20260101-000000', 'world-20260102-000000')) {
            if (Test-Path -LiteralPath (Join-Path $bk $seed)) { Ok "[$CaseName] 保留策略未执行（$seed 还在）" }
            else { Bad "[$CaseName] 保留策略未执行（$seed 还在）" '失败时仍然删除了旧备份 —— 双输' }
        }

        if ($partials.Count -ge 1) {
            $mf = Join-Path $partials[0].FullName 'manifest.json'
            if (Test-Path -LiteralPath $mf) {
                $m = Get-Content -LiteralPath $mf -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($m.status -eq 'failed') { Ok "[$CaseName] 失败 manifest 记 status=failed" } else { Bad "[$CaseName] 失败 manifest 记 status=failed" "status=$($m.status)" }
                if (@($m.failure.gate).Count -gt 0) { Ok "[$CaseName] 失败 manifest 记了闸门原因" ((@($m.failure.gate))[0]) }
                else { Bad "[$CaseName] 失败 manifest 记了闸门原因" 'failure.gate 为空' }
                $wd = @($m.worldDimensions)
                if ($wd.Count -ge 1 -and @($wd | Where-Object { $_.name -eq 'world' }).Count -eq 1) { Ok "[$CaseName] 失败 manifest 记录了维度解析结果" (($wd | ForEach-Object { "$($_.name)@$($_.path)" }) -join ' | ') }
                else { Bad "[$CaseName] 失败 manifest 记录了维度解析结果" 'worldDimensions 缺 world' }
            } else {
                Bad "[$CaseName] 失败 manifest 存在" '没有 manifest.json'
            }
            # E) 半成品不能被当成备份
            $vr = Invoke-PsFile -File $verifyScript -Arguments @('-BackupDir', $partials[0].FullName)
            if ($vr.Code -ne 0) { Ok "[$CaseName] verify 把 .partial 判为不合格" "exit=$($vr.Code)" }
            else { Bad "[$CaseName] verify 把 .partial 判为不合格" 'exit=0 —— 半成品会被当成备份' }
        }
    }

    $fixA = $null
    $fixB = $null
    try {
        $fixA = New-GateFixture -Tag 'noworld'
        Test-GateRefusal -CaseName '无世界目录' -Fix $fixA -ExpectPattern '主世界未进包'

        $fixB = New-GateFixture -Tag 'noeveldat' -WithWorldNoLevelDat
        Test-GateRefusal -CaseName 'world 是空壳（无 level.dat）' -Fix $fixB -ExpectPattern 'level.dat'
    } finally {
        foreach ($fx in @($fixA, $fixB)) {
            if ($fx -and (Test-Path -LiteralPath $fx)) { Remove-Item -LiteralPath $fx -Recurse -Force -ErrorAction SilentlyContinue }
        }
    }
}

# ══ 结论 ═══════════════════════════════════════════════════════════
Write-Host ''
if ($script:fail -eq 0) {
    Write-Host "ALL PASS: $script:pass 项通过，0 失败（世界备份闸门的反向断言成立）" -ForegroundColor Green
    exit 0
} else {
    Write-Host "HAS FAILURES: $script:pass 项通过，$script:fail 项失败" -ForegroundColor Red
    exit 1
}

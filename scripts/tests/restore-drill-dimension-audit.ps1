<#
.SYNOPSIS
    对一次恢复演练的产物做**逐维度**体检（t2 交付物），只读、不改任何东西。

.DESCRIPTION
    为什么不能只读 report.json：
      演练报告里的 region 数、level.dat 结论都是"脚本自己说的"。要回答"这份备份到底
      能不能恢复"，得看**恢复出来的磁盘事实**：目录在不在、level.dat 有没有、region/*.mca
      几个、总共多少字节、包内条目数与落地文件数是否对得上。
    所以本脚本对每个维度做两件事：
      A. 直接读备份 zip 的条目清单（备份侧事实）；
      B. 直接量恢复出来的目录（恢复侧事实），两边逐项对照。
    另外检查 server-config：包内条目第一段是否是 Leaf（server-config/），以及剥离后落到
    <drill>/server/、<drill>/config/ 的文件数 —— 这就是 scripts/lib/zip_layout.ps1 的契约。

.PARAMETER BackupDir
    被演练的备份目录。

.PARAMETER DrillRoot
    演练产物目录（restore-drill.ps1 -KeepArtefacts 留下的那个）。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts/tests/restore-drill-dimension-audit.ps1 `
        -BackupDir data/backups/world-20261116-124325 -DrillRoot data/tmp/drill-20261120-213359
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$BackupDir,
    [Parameter(Mandatory = $true)][string]$DrillRoot
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if (-not [System.IO.Path]::IsPathRooted($BackupDir)) { $BackupDir = Join-Path $root $BackupDir }
if (-not [System.IO.Path]::IsPathRooted($DrillRoot)) { $DrillRoot = Join-Path $root $DrillRoot }
Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue

$script:bad = 0
function Head([string]$t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }
function Good([string]$t, [string]$d = '') { Write-Host ("  OK   {0} {1}" -f $t, $d) -ForegroundColor Green }
function Bad2([string]$t, [string]$d = '') { $script:bad++; Write-Host ("  BAD  {0} {1}" -f $t, $d) -ForegroundColor Red }

$dims = @('world', 'world_nether', 'world_the_end')
$drillServer = Join-Path $DrillRoot 'server'

Head "备份：$BackupDir"
Head "恢复产物：$DrillRoot"
if (-not (Test-Path -LiteralPath $DrillRoot)) { throw "演练目录不存在：$DrillRoot" }

$summary = New-Object System.Collections.Generic.List[object]

foreach ($dim in $dims) {
    Head "维度 $dim"
    $zipPath = Join-Path $BackupDir "$dim.zip"
    $restored = Join-Path $drillServer $dim

    # ── A. 备份侧（直接读 zip 条目）──────────────────────────────
    $zipEntries = 0
    $zipBytes = [int64]0
    $zipMca = 0
    $zipLevelDat = $false
    $zipRootOk = $true
    if (-not (Test-Path -LiteralPath $zipPath)) {
        Bad2 "$dim.zip 存在" $zipPath
    } else {
        $zip = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
        try {
            foreach ($ze in $zip.Entries) {
                if ($ze.FullName.EndsWith('/')) { continue }
                $zipEntries++
                $zipBytes += [int64]$ze.Length
                if ($ze.FullName -match "/region/.*\.mca$") { $zipMca++ }
                if ($ze.FullName -eq "$dim/level.dat") { $zipLevelDat = $true }
                if (-not $ze.FullName.StartsWith("$dim/")) { $zipRootOk = $false }
            }
        } finally { $zip.Dispose() }
        Good "$dim.zip 可打开" "条目=$zipEntries 解压后字节=$zipBytes region/*.mca=$zipMca level.dat=$zipLevelDat"
        if (-not $zipRootOk) { Bad2 "$dim.zip 所有条目都在 $dim/ 下" '有条目跑到了别的顶层目录' }
        if (-not $zipLevelDat) { Bad2 "$dim.zip 含 $dim/level.dat" }
    }

    # ── B. 恢复侧（直接量磁盘）──────────────────────────────────
    if (-not (Test-Path -LiteralPath $restored)) {
        Bad2 "$dim 已解出到演练目录" $restored
        $summary.Add([pscustomobject]@{ Dim = $dim; ZipEntries = $zipEntries; ZipBytes = $zipBytes; ZipMca = $zipMca; RestoredFiles = 0; RestoredBytes = 0; RestoredMca = 0; LevelDat = $false })
        continue
    }
    $files = @(Get-ChildItem -LiteralPath $restored -Recurse -File -Force)
    $bytes = [int64](($files | Measure-Object -Property Length -Sum).Sum)
    $mca = @($files | Where-Object { $_.DirectoryName -match '[\\/]region$' -and $_.Extension -eq '.mca' }).Count
    $hasLevelDat = Test-Path -LiteralPath (Join-Path $restored 'level.dat')
    Good "$dim 已解出" "文件=$($files.Count) 字节=$bytes region/*.mca=$mca level.dat=$hasLevelDat"
    if (-not $hasLevelDat) { Bad2 "$dim/level.dat 存在于恢复目录" }
    if ($mca -ne $zipMca) { Bad2 "$dim 的 region/*.mca 数与包内一致" "包内=$zipMca 恢复=$mca" } else { Good "$dim region/*.mca 数与包内一致" "$mca" }

    # 包内每个条目都必须真的落到磁盘（这才是"能不能解出来"的判据）
    $zipNameSet = @{}
    $z3 = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
    try {
        foreach ($ze in $z3.Entries) {
            if ($ze.FullName.EndsWith('/')) { continue }
            $zipNameSet[$ze.FullName.Substring($dim.Length + 1)] = $true
        }
    } finally { $z3.Dispose() }
    $missingNames = New-Object System.Collections.Generic.List[string]
    foreach ($rel in $zipNameSet.Keys) {
        if (-not (Test-Path -LiteralPath (Join-Path $restored $rel))) { $missingNames.Add($rel) }
    }
    if ($missingNames.Count -eq 0) { Good "$dim 包内 $($zipNameSet.Count) 个条目全部落到磁盘" } else { Bad2 "$dim 包内条目全部落到磁盘" ("缺 $($missingNames.Count) 个，例如 " + (($missingNames | Select-Object -First 3) -join ', ')) }

    # 多出来的文件必须是**服务端启动时自己生成**的（备份按契约排除 session.lock，
    # 演练真的起了服 ⇒ 它会重建 session.lock）。多出别的东西说明有脚本/插件在写存档，值得知道。
    $extras = New-Object System.Collections.Generic.List[string]
    $restoredFull = (Resolve-Path -LiteralPath $restored).Path.TrimEnd('\', '/')
    foreach ($f in $files) {
        $rel = $f.FullName.Substring($restoredFull.Length + 1).Replace('\', '/')
        if (-not $zipNameSet.ContainsKey($rel)) { $extras.Add($rel) }
    }
    $serverGenerated = @('session.lock')
    $unexpected = @($extras | Where-Object { $serverGenerated -notcontains $_ })
    if ($unexpected.Count -eq 0) {
        Good "$dim 没有意外的额外文件" $(if ($extras.Count -gt 0) { "服务端启动生成：" + ($extras -join ', ') } else { '无' })
    } else {
        Bad2 "$dim 没有意外的额外文件" ("出现包内没有的文件：" + (($unexpected | Select-Object -First 3) -join ', '))
    }

    $summary.Add([pscustomobject]@{ Dim = $dim; ZipEntries = $zipEntries; ZipBytes = $zipBytes; ZipMca = $zipMca; RestoredFiles = $files.Count; RestoredBytes = $bytes; RestoredMca = $mca; LevelDat = $hasLevelDat })
}

# ── server-config：Leaf 前缀剥离 ─────────────────────────────────────
Head 'server-config 包内契约（zip_layout.ps1）'
$cfgZip = Join-Path $BackupDir 'server-config.zip'
if (-not (Test-Path -LiteralPath $cfgZip)) {
    Bad2 'server-config.zip 存在'
} else {
    $names = @()
    $z = [System.IO.Compression.ZipFile]::OpenRead($cfgZip)
    try { $names = @($z.Entries | Where-Object { -not $_.FullName.EndsWith('/') } | ForEach-Object { $_.FullName }) } finally { $z.Dispose() }
    $leafCount = @($names | Where-Object { $_ -like 'server-config/*' }).Count
    $legacy = @($names | Where-Object { $_ -like 'server/*' -or $_ -like 'config/*' }).Count
    Write-Host ("  包内条目：{0} 个；带 Leaf 前缀(server-config/…)：{1}；旧包形态(server/… 或 config/…)：{2}" -f $names.Count, $leafCount, $legacy)
    if ($leafCount -eq $names.Count -and $legacy -eq 0) { Good '包内条目全部按 "<Leaf>/<rel>" 契约' "Leaf=server-config" } else { Bad2 '包内条目符合 Leaf 契约' "带前缀=$leafCount 旧形态=$legacy" }

    # 剥离后的落位：drill/server/… 与 drill/config/…
    $restoredCfg = @()
    foreach ($n in $names) {
        if (-not $n.StartsWith('server-config/')) { continue }
        $rel = $n.Substring('server-config/'.Length)
        $restoredCfg += (Join-Path $DrillRoot $rel)
    }
    $missing = @($restoredCfg | Where-Object { -not (Test-Path -LiteralPath $_) })
    if ($missing.Count -eq 0) {
        Good '剥离 Leaf 后全部落位' "$($restoredCfg.Count) 个文件（drill/server/… + drill/config/…）"
    } else {
        Bad2 '剥离 Leaf 后全部落位' ("缺 $($missing.Count) 个，例如 " + (($missing | Select-Object -First 3) -join ', '))
    }
    # 逐字节对照：包内内容 vs 落盘内容（只比大小与 SHA256）
    # ★ 唯一的**预期差异**：server/server.properties —— 演练会把端口/RCON 口令改回隔离值
    #   （restore-drill.ps1 的断言 13 明确要求"演练口令已注入"）。所以这里不是放过它，
    #   而是把它钉死：差异**只许**出现在这几个键上，其余行必须逐字节相同。
    $mismatch = New-Object System.Collections.Generic.List[string]
    $propsNote = ''
    $z2 = [System.IO.Compression.ZipFile]::OpenRead($cfgZip)
    try {
        foreach ($ze in $z2.Entries) {
            if ($ze.FullName.EndsWith('/')) { continue }
            if (-not $ze.FullName.StartsWith('server-config/')) { continue }
            $rel = $ze.FullName.Substring('server-config/'.Length)
            $dst = Join-Path $DrillRoot $rel
            if (-not (Test-Path -LiteralPath $dst)) { continue }
            $inZip = New-Object byte[] ([int]$ze.Length)
            $s = $ze.Open(); try { $read = 0; while ($read -lt $inZip.Length) { $n2 = $s.Read($inZip, $read, $inZip.Length - $read); if ($n2 -le 0) { break }; $read += $n2 } } finally { $s.Dispose() }
            $onDisk = [System.IO.File]::ReadAllBytes($dst)
            if ($rel -eq 'server/server.properties') {
                $zipLines = [System.Text.Encoding]::UTF8.GetString($inZip) -split "`r?`n"
                $diskLines = [System.Text.Encoding]::UTF8.GetString($onDisk) -split "`r?`n"
                if ($zipLines.Count -ne $diskLines.Count) {
                    $mismatch.Add("$rel（行数 $($zipLines.Count) → $($diskLines.Count)）")
                    continue
                }
                # 演练**必须**改的几个键（隔离服的端口/口令/规模）——除此之外一行都不许动。
                # 实测差异清单（64 行里正好 6 行）：首行 '#' 时间戳注释 + server-port / rcon.port /
                # rcon.password / max-players / motd。其余 58 行逐字节相同 ⇒ 配置确实来自备份。
                $allowed = @('server-port', 'server-ip', 'enable-rcon', 'rcon.port', 'rcon.password', 'max-players', 'motd')
                $badLines = New-Object System.Collections.Generic.List[string]
                $changedKeys = New-Object System.Collections.Generic.List[string]
                for ($i = 0; $i -lt $zipLines.Count; $i++) {
                    if ($zipLines[$i] -ceq $diskLines[$i]) { continue }
                    if ($zipLines[$i].StartsWith('#') -and $diskLines[$i].StartsWith('#')) { $changedKeys.Add('#注释行(时间戳)'); continue }   # server 重写的头注释
                    $key = ($zipLines[$i] -split '=')[0]
                    if ($allowed -contains $key) { $changedKeys.Add($key); continue }
                    $badLines.Add("第 $($i + 1) 行 '$key' 被改动（演练不该动它）")
                }
                if ($badLines.Count -gt 0) { $mismatch.Add("$rel：" + ($badLines -join '; ')) }
                else { $propsNote = "server.properties 只改了演练需要的键：" + (($changedKeys | Sort-Object -Unique) -join ',') }
                continue
            }
            $h1 = [System.Security.Cryptography.SHA256]::Create(); try { $a = (($h1.ComputeHash($inZip) | ForEach-Object { $_.ToString('x2') }) -join '') } finally { $h1.Dispose() }
            $h2 = [System.Security.Cryptography.SHA256]::Create(); try { $b = (($h2.ComputeHash($onDisk) | ForEach-Object { $_.ToString('x2') }) -join '') } finally { $h2.Dispose() }
            if ($a -ne $b) { $mismatch.Add($rel) }
        }
    } finally { $z2.Dispose() }
    if ($mismatch.Count -eq 0) { Good '落盘内容与包内逐字节一致' $(if ($propsNote) { "（$propsNote）" } else { '' }) } else { Bad2 '落盘内容与包内逐字节一致' ("不一致：" + (($mismatch | Select-Object -First 3) -join '; ')) }
}

# ── 汇总表 ───────────────────────────────────────────────────────────
Head '逐维度汇总'
$summary | Format-Table -AutoSize | Out-String | Write-Host

$totalZipBytes = [int64](($summary | Measure-Object -Property ZipBytes -Sum).Sum)
Write-Host ("  三维度包内解压后总字节：{0}（{1:N1} MB）" -f $totalZipBytes, ($totalZipBytes / 1MB))

Head '结论'
if ($script:bad -eq 0) {
    Write-Host '  三个维度全部可解出、level.dat 齐全、region 数一致；server-config 按 Leaf 契约正确剥离。' -ForegroundColor Green
    exit 0
} else {
    Write-Host ("  有 {0} 项不合格（见上面 BAD）。" -f $script:bad) -ForegroundColor Red
    exit 1
}

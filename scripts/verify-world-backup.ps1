<#
.SYNOPSIS
    验证一个世界备份**真的可用**（OPS-012；R4 审计 B2 假绿灯修复）。

.DESCRIPTION
    报告的核心批评不是"没备份"，而是"**恢复能力尚无验证证据**"：
    有 zip 不等于能恢复 —— 可能缺 region、level.dat 坏、压缩包只成功了一半。
    上一版验证器的实际判据是"`regions.Count -gt 0`"和"至少一个 memory.json"，
    于是"只剩 1/6 个 region、完全没有 bots.zip"的备份照样 ALL PASS、exit 0（R4 审计 B2，已实测）。

    本脚本现在做**只读**核验（绝不写世界目录），判据全部来自 manifest 的**逐项相等**：

      1. 目录本身不是半成品（`.partial` 一律 FAIL —— 那说明 backup-world.ps1 没走完 rename）；
      2. manifest.json 存在、可解析，且 **schemaVersion >= 2**（旧 manifest 没有计数，无法证明完整性 → FAIL）；
      3. 每个条目：文件存在、字节数相等；**默认只比抽样条目的 SHA256**（见下），`-Deep` 才比整包 SHA256；
      4. 每个 zip：条目数 == manifest.fileCount、解压总字节 == manifest.totalUncompressedBytes、
         **清单摘要（排序后的 `路径<TAB>字节数` 的 SHA256）逐字节相等** —— 少一个文件/大小变了都会 FAIL；
      5. 计数逐项相等：region 数、playerdata 数、memory.json 数、bot 数、mca 总数、level.dat 字节数；
      6. 世界：level.dat 必须能 gunzip 且首字节是 0x0a（TAG_Compound）；每个 `region/*.mca` 头部
         必须可解析（≥8192 字节、4096 字节扇区表、至少 1 个 chunk 偏移非 0）；
      7. 机器人：`bots/_board/board.sqlite` **必须存在**且字节/SHA256 与 manifest 相等，
         解出来跑 **PRAGMA integrity_check = ok**，并核对 user_version 与 jobs/claims/shared 行数；
      8. 完整性：manifest.components 必须同时含 `world` 与 `bots`，每个组件都要有对应 zip 且出现在 entries 里 ——
         **缺 bots.zip 不再是"跳过"，而是 FAIL**。

    一条都不满足就 exit 1。这里宁可响一声，也不要再给假绿灯。

.PARAMETER BackupDir
    备份目录（backup-world.ps1 生成的 backups/world-<时间戳>）。

.PARAMETER Deep
    ★ PERF-11（2026-11-15）：**全量**校验（逐字节）。默认是"抽样"校验：
      · 整包 SHA256 是"把整个 zip 再读一遍"，一个 5GB 的备份要多花几分钟 I/O；
      · 默认改为比对 manifest 里的 `sampleHashes`（备份时**写 zip 那一趟顺手算的**，
        因此不多读一遍源数据），外加清单摘要/条目数/解压总字节/region 头部/库 integrity_check；
      · 加 -Deep 就回到"整包 SHA256 + 每个库副本 SHA256"的逐字节口径。
      库副本的 SHA256 无论哪种模式都照算 —— 它本来就要解压出来跑 integrity_check，不多读一遍。

.EXAMPLE
    powershell -File scripts\verify-world-backup.ps1 -BackupDir backups\world-20261106-183000

.EXAMPLE
    # 逐字节全量校验（发版/长期归档前跑这个）
    powershell -File scripts\verify-world-backup.ps1 -BackupDir backups\world-20261106-183000 -Deep
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$BackupDir,
    [switch]$Deep
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
# ★ R8 #7（2026-11-14）：任务板库"哪些键算板库"的判据只有一份（scripts/lib/board_paths.ps1），
#   与 backup-world.ps1 / restore-drill.ps1 同一份。本脚本原来硬编码旧路径 bots/_board/board.sqlite，
#   把新备份（bots/_worlds/<id>/_board/board.sqlite）误判成坏包（真实备份 136/1 的唯一失败）。
$boardLib = Join-Path $PSScriptRoot 'lib/board_paths.ps1'
if (-not (Test-Path -LiteralPath $boardLib)) { throw "缺少板库路径判据库：$boardLib" }
. $boardLib

# ★ P0（2026-11-20）：世界维度的布局判据与 backup-world.ps1 同一份（scripts/lib/repo_paths.ps1）。
#   校验必须能回答"manifest 里记的那条维度路径，是不是本仓库当前布局里的那条" ——
#   否则一份"从别处拷来的、或按旧布局产出的"备份会被当成合格品。
$pathsLib = Join-Path $PSScriptRoot 'lib/repo_paths.ps1'
if (-not (Test-Path -LiteralPath $pathsLib)) { throw "缺少路径布局库：$pathsLib" }
. $pathsLib
# repo_paths.ps1 自带 Set-StrictMode -Version Latest；dot-source 会带进本脚本作用域，
# 而本脚本大量读取"可能不存在的 JSON 字段"（严格模式下会抛）。就地关回去。
Set-StrictMode -Off
if (-not [System.IO.Path]::IsPathRooted($BackupDir)) { $BackupDir = Join-Path $root $BackupDir }

$script:pass = 0
$script:fail = 0
$script:warn = 0
function Ok([string]$name, [string]$detail = '') { $script:pass++; Write-Host "PASS $name $detail" -ForegroundColor Green }
function Bad([string]$name, [string]$detail = '') { $script:fail++; Write-Host "FAIL $name $detail" -ForegroundColor Red }
function Warn([string]$name, [string]$detail = '') { $script:warn++; Write-Host "WARN $name $detail" -ForegroundColor Yellow }
function Info([string]$msg) { Write-Host "    $msg" -ForegroundColor DarkGray }

# ── 与 backup-world.ps1 完全一致的计数/摘要口径 ───────────────────────
function Get-TextSha256([string]$Text) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
        return (($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') }) -join '')
    } finally { $sha.Dispose() }
}

function Get-EntryCounts {
    param([object[]]$Entries, [string]$Leaf)

    $levelDat = @($Entries | Where-Object { $_.Name -eq "$Leaf/level.dat" })
    $botDirs = @()
    if ($Leaf -eq 'bots') {
        $botDirs = @($Entries |
            ForEach-Object { ($_.Name -split '/')[1] } |
            Where-Object { $_ } |
            Sort-Object -Unique)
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

function Invoke-BoardQuery {
    param([string]$DbPath, [bool]$ReadOnly = $false)

    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('wbackup-sql-' + [guid]::NewGuid().ToString('n').Substring(0, 8))
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    $roArg = 'rw'
    if ($ReadOnly) { $roArg = 'ro' }
    try {
        $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
        if ($nodeCmd) {
            $jsPath = Join-Path $tmp 'q.js'
            $js = @'
const { DatabaseSync } = require('node:sqlite');
const ro = process.argv[3] === 'ro';
const db = new DatabaseSync(process.argv[2], { readOnly: ro });
const uv = db.prepare('PRAGMA user_version').get().user_version;
const ic = db.prepare('PRAGMA integrity_check').all().map(r => Object.values(r)[0]).join(';');
const tables = {};
for (const t of ['jobs', 'claims', 'shared']) {
  try { tables[t] = db.prepare('select count(*) as c from ' + t).get().c; }
  catch (e) { tables[t] = null; }
}
console.log(JSON.stringify({ userVersion: uv, integrity: ic, tables }));
db.close();
'@
            Set-Content -LiteralPath $jsPath -Value $js -Encoding UTF8
            $out = & $nodeCmd.Path $jsPath $DbPath $roArg 2>$null
            if ($LASTEXITCODE -eq 0 -and $out) {
                return ($out | Out-String | ConvertFrom-Json)
            }
        }

        $pyCmd = Get-Command python -ErrorAction SilentlyContinue
        if ($pyCmd) {
            $pyPath = Join-Path $tmp 'q.py'
            $py = @'
import json, sqlite3, sys
p = sys.argv[1].replace('\\', '/')
uri = 'file:' + p + ('?mode=ro' if sys.argv[2] == 'ro' else '')
c = sqlite3.connect(uri, uri=True)
out = {'userVersion': c.execute('pragma user_version').fetchone()[0],
       'integrity': ';'.join(r[0] for r in c.execute('pragma integrity_check')),
       'tables': {}}
for t in ('jobs', 'claims', 'shared'):
    try:
        out['tables'][t] = c.execute('select count(*) from ' + t).fetchone()[0]
    except Exception:
        out['tables'][t] = None
print(json.dumps(out))
c.close()
'@
            Set-Content -LiteralPath $pyPath -Value $py -Encoding UTF8
            $out = & $pyCmd.Path $pyPath $DbPath $roArg 2>$null
            if ($LASTEXITCODE -eq 0 -and $out) {
                return ($out | Out-String | ConvertFrom-Json)
            }
        }
        return $null
    } finally {
        Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Test-McaHeader([System.IO.Compression.ZipArchiveEntry]$Entry) {
    # 返回 $null = 正常，否则返回问题描述
    if ($Entry.Length -lt 8192) { return "只有 $($Entry.Length) 字节（<8192 = 头部不完整）" }
    $s = $Entry.Open()
    try {
        $buf = New-Object byte[] 4096
        $read = 0
        while ($read -lt 4096) {
            $n = $s.Read($buf, $read, 4096 - $read)
            if ($n -le 0) { break }
            $read += $n
        }
    } finally { $s.Dispose() }
    if ($read -lt 4096) { return "扇区表不足 4096 字节（只有 $read）" }
    $nz = 0
    for ($i = 0; $i -lt 1024; $i++) {
        $o = $i * 4
        if ($buf[$o] -ne 0 -or $buf[$o + 1] -ne 0 -or $buf[$o + 2] -ne 0 -or $buf[$o + 3] -ne 0) { $nz++ }
    }
    if ($nz -eq 0) { return '扇区表全 0（没有任何 chunk → 空白区块）' }
    return $null
}

function Expand-ZipEntry([System.IO.Compression.ZipArchiveEntry]$Entry, [string]$DestPath) {
    # ★ PERF-11：解压与哈希同一趟（解压本来就要读这些字节，别再读一遍）
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $s = $Entry.Open()
        try {
            $out = [System.IO.File]::Create($DestPath)
            try {
                $buf = New-Object byte[] (64 * 1024)
                while ($true) {
                    $n = $s.Read($buf, 0, $buf.Length)
                    if ($n -le 0) { break }
                    [void]$sha.TransformBlock($buf, 0, $n, $null, 0)
                    $out.Write($buf, 0, $n)
                }
            } finally { $out.Dispose() }
        } finally { $s.Dispose() }
        [void]$sha.TransformFinalBlock((New-Object byte[] 0), 0, 0)
        return (($sha.Hash | ForEach-Object { $_.ToString('x2') }) -join '')
    } finally { $sha.Dispose() }
}

function Get-ZipEntrySha256([System.IO.Compression.ZipArchiveEntry]$Entry) {
    # 只算哈希、不落盘（抽样校验用）
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $s = $Entry.Open()
        try {
            $buf = New-Object byte[] (64 * 1024)
            while ($true) {
                $n = $s.Read($buf, 0, $buf.Length)
                if ($n -le 0) { break }
                [void]$sha.TransformBlock($buf, 0, $n, $null, 0)
            }
        } finally { $s.Dispose() }
        [void]$sha.TransformFinalBlock((New-Object byte[] 0), 0, 0)
        return (($sha.Hash | ForEach-Object { $_.ToString('x2') }) -join '')
    } finally { $sha.Dispose() }
}

Add-Type -AssemblyName System.IO.Compression -ErrorAction SilentlyContinue
Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue

# ── 0) 目录本身 ─────────────────────────────────────────────────────
if (-not (Test-Path -LiteralPath $BackupDir)) { Bad '备份目录存在' $BackupDir; exit 1 }
Ok '备份目录存在' $BackupDir

$dirItem = Get-Item -LiteralPath $BackupDir
if ($dirItem.Name -like '*.partial') {
    Bad '备份目录是完成品' "目录名以 .partial 结尾（$($dirItem.Name)）—— 说明 backup-world.ps1 没走完原子 rename，这是半成品，不是备份"
}

# ── 1) manifest ─────────────────────────────────────────────────────
$manifest = $null
$mf = Join-Path $BackupDir 'manifest.json'
if (-not (Test-Path -LiteralPath $mf)) {
    Bad 'manifest.json 存在' '（没有 manifest 就无法证明完整性；旧的手工拷贝不算备份）'
    Write-Host ''
    Write-Host "HAS FAILURES: $script:pass 项通过，$script:fail 项失败" -ForegroundColor Red
    exit 1
}
try {
    $manifest = Get-Content -LiteralPath $mf -Raw -Encoding UTF8 | ConvertFrom-Json
    Ok 'manifest.json 可解析' "createdAt=$($manifest.createdAt)"
} catch {
    Bad 'manifest.json 可解析' $_.Exception.Message
    Write-Host ''
    Write-Host "HAS FAILURES: $script:pass 项通过，$script:fail 项失败" -ForegroundColor Red
    exit 1
}

$schema = 0
if ($null -ne $manifest.schemaVersion) { $schema = [int]$manifest.schemaVersion }
if ($schema -ge 3) {
    Ok 'manifest 含计数/清单摘要/来源（schemaVersion>=3）' "schemaVersion=$schema mode=$($manifest.mode)"
} else {
    Bad 'manifest 含计数/清单摘要/来源（schemaVersion>=3）' ("schemaVersion=$schema —— 旧格式没有来源与 SQLite 快照字段（t8 之前），请用新版 backup-world.ps1 重做")
}

if ($manifest.consistent -eq $true) {
    Ok '备份时保证了一致性' $manifest.note
} else {
    Warn '备份时未保证一致性' "$($manifest.note)"
}
if ($manifest.mode -eq 'Cold' -and $manifest.consistent -ne $true) {
    Bad '冷备标记与一致性自洽' "mode=Cold 但 consistent=$($manifest.consistent)"
}
if ($manifest.sourceQuiescent -eq $true) {
    Ok '复制期间源目录零变更（快照是同一时刻的）'
} else {
    Bad '复制期间源目录零变更（快照是同一时刻的）' 'manifest 没有 sourceQuiescent=true —— 无法证明备份不是"边写边拷"，请用新版 backup-world.ps1 重做'
}
if ($manifest.openDbHandles -and @($manifest.openDbHandles).Count -gt 0) {
    Info ("备份时仍有进程开着任务板库：{0}（已通过「零变更」证明兜底）" -f (@($manifest.openDbHandles) -join ', '))
}

$entries = @($manifest.entries)
if ($entries.Count -eq 0) { Bad 'manifest 列出了条目' 'entries 为空' }

# ── 2) 逐条目：字节 / SHA256 / zip 清单 ──────────────────────────────
$kindSeen = @{}
$zipByLeaf = @{}
$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('wbackup-verify-' + [guid]::NewGuid().ToString('n').Substring(0, 8))

try {
    foreach ($e in $entries) {
        if (-not $e.name) { Bad '条目有 name 字段' 'manifest 条目缺 name'; continue }
        $leaf = $e.name
        if ($leaf -like '*.zip') { $leaf = $leaf.Substring(0, $leaf.Length - 4) }

        $p = Join-Path $BackupDir $e.name
        if (-not (Test-Path -LiteralPath $p)) {
            Bad "存在 $($e.name)" "manifest 声明了但它不在备份目录里"
            continue
        }
        Ok "存在 $($e.name)"

        $size = (Get-Item -LiteralPath $p).Length
        if ($null -eq $e.bytes) { Bad "$($e.name) 有字节数记录" 'manifest 缺 bytes' }
        elseif ($size -ne [int64]$e.bytes) { Bad "$($e.name) 大小一致" "manifest=$($e.bytes) 实际=$size" }
        else { Ok "$($e.name) 大小一致" "$size 字节" }

        # ★ PERF-11：整包 SHA256 = 把整个 zip 再读一遍。默认（抽样模式）跳过它，
        #   改由下面"抽样条目 SHA256 + 清单摘要 + 条目数/总字节"共同证明完整性；
        #   -Deep 才做逐字节的整包比对。
        if ($null -eq $e.sha256) {
            Bad "$($e.name) 有 SHA256 记录" 'manifest 缺 sha256'
        }
        elseif (-not $Deep) {
            Info ("{0} 整包 SHA256：抽样模式跳过（加 -Deep 逐字节比对；manifest={1}…）" -f $e.name, ([string]$e.sha256).Substring(0, 12))
        }
        else {
            $h = (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash
            if ($h -ne $e.sha256) { Bad "$($e.name) SHA256 一致" "manifest=$($e.sha256) 实际=$h" }
            else { Ok "$($e.name) SHA256 一致" }
        }

        if (-not $e.kind) {
            Bad "$($e.name) 有组件类型（kind）" 'manifest 缺 kind（旧格式），无法判断该用哪套断言'
        } else {
            $kindSeen[$e.kind] = $true
        }

        # 来源可追溯（t8）：每个条目必须写明它到底来自磁盘哪里，否则"恢复到哪"全靠猜
        if ($e.source) { Ok "$($e.name) 记录了来源路径" $e.source }
        else { Bad "$($e.name) 记录了来源路径" 'manifest 缺 source —— 看不出这个包是从哪拷来的' }
        if ($e.sourceAbs) { } else { Bad "$($e.name) 记录了来源绝对路径" 'manifest 缺 sourceAbs' }

        if ($e.name -notlike '*.zip') { continue }

        # —— 打开 zip，重算清单 ——
        $zip = $null
        try {
            $zip = [System.IO.Compression.ZipFile]::OpenRead($p)
            Ok "$($e.name) 可打开" "条目数=$($zip.Entries.Count)"
        } catch {
            Bad "$($e.name) 可打开" $_.Exception.Message
            continue
        }

        try {
            $items = New-Object System.Collections.Generic.List[object]
            foreach ($ze in $zip.Entries) {
                if ($ze.FullName.EndsWith('/')) { continue }
                $items.Add([pscustomobject]@{ Name = $ze.FullName; Size = [int64]$ze.Length })
            }
            $itemsArr = $items.ToArray()

            $total = [int64]0
            $lines = New-Object System.Collections.Generic.List[string]
            foreach ($i in $itemsArr) {
                $total += $i.Size
                $lines.Add("$($i.Name)`t$($i.Size)")
            }
            $arr = $lines.ToArray()
            [Array]::Sort($arr, [System.StringComparer]::Ordinal)
            $digest = Get-TextSha256 (($arr -join "`n") + "`n")

            $counts = Get-EntryCounts -Entries $itemsArr -Leaf $leaf
            $mc = $e.counts

            # 条目数 / 总字节 / 清单摘要（"少 5/6 个 region" 就死在这里）
            if ($null -eq $mc) {
                Bad "$($e.name) 有计数记录" 'manifest 缺 counts（旧格式）'
            } else {
                if ($null -ne $mc.fileCount) {
                    if ([int64]$mc.fileCount -ne [int64]$itemsArr.Count) {
                        Bad "$($e.name) 文件数一致" "manifest=$($mc.fileCount) 实际=$($itemsArr.Count)"
                    } else { Ok "$($e.name) 文件数一致" "$($itemsArr.Count)" }
                } else { Bad "$($e.name) 文件数一致" 'manifest 缺 counts.fileCount' }

                if ($null -ne $e.totalUncompressedBytes) {
                    if ([int64]$e.totalUncompressedBytes -ne $total) {
                        Bad "$($e.name) 解压总字节一致" "manifest=$($e.totalUncompressedBytes) 实际=$total"
                    } else { Ok "$($e.name) 解压总字节一致" "$total" }
                } else { Bad "$($e.name) 解压总字节一致" 'manifest 缺 totalUncompressedBytes' }

                if ($e.inventoryDigest) {
                    if ($e.inventoryDigest -ne $digest) {
                        Bad "$($e.name) 清单摘要一致" "manifest=$($e.inventoryDigest) 实际=$digest（有文件增删或大小变化）"
                    } else { Ok "$($e.name) 清单摘要一致" $digest.Substring(0, 12) + '…' }
                } else { Bad "$($e.name) 清单摘要一致" 'manifest 缺 inventoryDigest' }

                # 计数逐项相等
                $pairs = @(
                    @{ key = 'regions'; label = 'region/*.mca' },
                    @{ key = 'playerdata'; label = 'playerdata/*.dat' },
                    @{ key = 'memoryJson'; label = 'memory.json' },
                    @{ key = 'bots'; label = 'bot 目录' },
                    @{ key = 'mcaTotal'; label = '*.mca 总数' }
                )
                foreach ($pr in $pairs) {
                    $want = $mc.($pr.key)
                    $got = $counts[$pr.key]
                    if ($null -eq $want) { continue }   # 该组件不适用（例如世界没有 bots 计数）
                    if ([int64]$want -ne [int64]$got) {
                        Bad "$($e.name) 含 $($pr.label) 数量相等" "manifest=$want 实际=$got"
                    } else { Ok "$($e.name) 含 $($pr.label) 数量相等" "$got" }
                }
                if ($null -ne $mc.levelDatBytes) {
                    if ([int64]$mc.levelDatBytes -ne [int64]$counts['levelDatBytes']) {
                        Bad "$($e.name) level.dat 大小一致" "manifest=$($mc.levelDatBytes) 实际=$($counts['levelDatBytes'])"
                    } else { Ok "$($e.name) level.dat 大小一致" "$($counts['levelDatBytes'])" }
                }
            }

            # —— 抽样条目 SHA256（默认模式的逐字节证据；PERF-11）——
            #   这些哈希是备份时**写 zip 那一趟**算出来的（不算额外读），所以这里只需读这几条。
            $samples = @($e.sampleHashes)
            if ($samples.Count -gt 0) {
                $sampleBad = New-Object System.Collections.Generic.List[string]
                foreach ($smp in $samples) {
                    if (-not $smp -or -not $smp.name) { continue }
                    $se = $zip.GetEntry([string]$smp.name)
                    if (-not $se) { $sampleBad.Add("$($smp.name)：包里没有这个条目"); continue }
                    if ($null -ne $smp.bytes -and [int64]$smp.bytes -ne [int64]$se.Length) {
                        $sampleBad.Add("$($smp.name)：大小不符（manifest=$($smp.bytes)，实际=$($se.Length)）"); continue
                    }
                    $sh = Get-ZipEntrySha256 $se
                    if ($sh -ne [string]$smp.sha256) { $sampleBad.Add("$($smp.name)：sha256 不符（manifest=$($smp.sha256)，实际=$sh）") }
                }
                if ($sampleBad.Count -eq 0) {
                    Ok "$($e.name) 抽样条目 SHA256 一致" ("{0} 条：{1}" -f $samples.Count, (($samples | ForEach-Object { $_.name }) -join ', '))
                } else {
                    Bad "$($e.name) 抽样条目 SHA256 一致" (($sampleBad | Select-Object -First 3) -join ' / ')
                }
            } elseif (-not $Deep -and $e.sha256) {
                # 旧备份（本次改动前生成）没有 sampleHashes ⇒ 回退到整包 SHA256，行为与以前一致
                Info "$($e.name) manifest 没有 sampleHashes（旧备份）→ 回退到整包 SHA256 校验"
                $hOld = (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash
                if ($hOld -ne $e.sha256) { Bad "$($e.name) SHA256 一致" "manifest=$($e.sha256) 实际=$hOld" }
                else { Ok "$($e.name) SHA256 一致" '（旧备份回退：整包）' }
            }

            # —— 世界：level.dat 真解压 + 每个 region 头部可解析 ——
            if ($e.kind -eq 'world') {
                $levelEntry = $zip.GetEntry("$leaf/level.dat")
                if (-not $levelEntry) {
                    Bad "$($e.name) 含 level.dat" "没有 $leaf/level.dat"
                } else {
                    $s = $levelEntry.Open()
                    try {
                        $gz = New-Object System.IO.Compression.GZipStream($s, [System.IO.Compression.CompressionMode]::Decompress)
                        $first = $gz.ReadByte()
                        $gz.Dispose()
                    } finally { $s.Dispose() }
                    if ($first -eq 0x0a) { Ok "$($e.name) level.dat 是合法 gzip/NBT" '首字节 0x0a（TAG_Compound）' }
                    else { Bad "$($e.name) level.dat 是合法 gzip/NBT" "解压后首字节=$first（不是 0x0a）" }
                }

                $regionEntries = @($zip.Entries | Where-Object { -not $_.FullName.EndsWith('/') -and $_.FullName -like '*/region/*.mca' })
                if ($regionEntries.Count -eq 0) {
                    Bad "$($e.name) 含 region/*.mca" '没有任何 region 文件 = 恢复出来是空世界'
                } else {
                    $brokenList = New-Object System.Collections.Generic.List[string]
                    foreach ($re in $regionEntries) {
                        $problem = Test-McaHeader $re
                        if ($problem) { $brokenList.Add("$($re.FullName)：$problem") }
                    }
                    if ($brokenList.Count -eq 0) {
                        Ok "$($e.name) 每个 region/*.mca 头部可解析" "$($regionEntries.Count) 个都至少有 1 个 chunk"
                    } else {
                        Bad "$($e.name) 每个 region/*.mca 头部可解析" (($brokenList | Select-Object -First 5) -join ' / ')
                    }
                }
            }

            # —— SQLite 快照（VACUUM INTO）：存在、字节/SHA256 相等、integrity_check=ok、行数一致 ——
            # 为什么必须核对 method：直接复制活跃库会丢掉还在 -wal 里的提交 ——
            # 实测 integrity_check 仍为 ok，但 shared 表 1→0（静默回退，任何"库能打开"的检查都发现不了）。
            $dbMap = $e.databases
            if ($e.kind -eq 'bots') {
                # ★ R8 #7（2026-11-14）：这里原来硬编码旧路径 `bots/_board/board.sqlite`，
                #   而新备份记的是 `bots/_worlds/<id>/_board/board.sqlite` ⇒ 真实备份
                #   136 通过 / 1 失败，**唯一失败就是这条**（新备份被误判成坏包）。
                #   现在以 **manifest 为准**（备份是真相，与 restore-drill 同一口径）：
                #     · 任何 `*/board.sqlite` 都算任务板快照；
                #     · 多个存档并存时，manifest 记的"当前世界那一份"（boardCurrent）必须在包里；
                #     · 旧备份没有 boardCurrent 字段 ⇒ 跳过那条附加检查（行为与以前兼容）。
                # 键的判定也只有一份（scripts/lib/board_paths.ps1）：manifest 是真相。
                $boardKeys = @(Get-ManifestBoardKeys -Databases $dbMap)
                if ($boardKeys.Count -eq 0) {
                    Bad "$($e.name) 含任务板快照" '任务板库不在包里 = 恢复后任务单/预约/共享地标全丢（manifest.databases 里没有任何 */board.sqlite）'
                } else {
                    Ok "$($e.name) 含任务板快照" ("$($boardKeys.Count) 个：" + ($boardKeys -join ', '))
                    $currentBoard = [string]$e.boardCurrent
                    if ($currentBoard) {
                        if ($boardKeys -contains $currentBoard) {
                            Ok "$($e.name) 含'当前世界'的任务板快照" $currentBoard
                        } else {
                            Bad "$($e.name) 含'当前世界'的任务板快照" ("manifest 的 boardCurrent=$currentBoard 不在 databases 里（实际：$($boardKeys -join ', ')）")
                        }
                    }
                }
            }
            if ($dbMap) {
                foreach ($dbProp in $dbMap.PSObject.Properties) {
                    $dbPath = $dbProp.Name
                    $meta = $dbProp.Value
                    $dbEntry = $zip.GetEntry($dbPath)   # databases 的键就是包内完整路径（如 bots/_board/board.sqlite）
                    if (-not $dbEntry) {
                        Bad "$($e.name) 含 $dbPath" 'manifest 声明了这个库，但包里没有'
                        continue
                    }
                    Ok "$($e.name) 含 $dbPath" "$($dbEntry.Length) 字节"

                    if ($meta.method -eq 'VACUUM INTO') { Ok "$dbPath 用 VACUUM INTO 取快照" }
                    else { Bad "$dbPath 用 VACUUM INTO 取快照" "method=$($meta.method) —— 直接复制活跃库会丢 -wal 里的提交（integrity_check 仍 ok，但行数会静默回退）" }

                    if ($null -ne $meta.bytes) {
                        if ([int64]$meta.bytes -ne [int64]$dbEntry.Length) { Bad "$dbPath 大小一致" "manifest=$($meta.bytes) 实际=$($dbEntry.Length)" }
                        else { Ok "$dbPath 大小一致" "$($dbEntry.Length)" }
                    } else { Bad "$dbPath 大小一致" 'manifest 缺 bytes' }

                    $work = Join-Path $tmpRoot ($leaf + '-' + ($dbPath -replace '[^A-Za-z0-9]', '_'))
                    New-Item -ItemType Directory -Force -Path $work | Out-Null
                    $dbCopy = Join-Path $work 'db.sqlite'
                    # ★ PERF-11：解压这一趟同时算 sha256（不再为哈希再读一遍这个库副本）
                    $dbSha = Expand-ZipEntry -Entry $dbEntry -DestPath $dbCopy

                    if ($meta.sha256) {
                        if ($dbSha -ne $meta.sha256) { Bad "$dbPath SHA256 一致" "manifest=$($meta.sha256) 实际=$dbSha" }
                        else { Ok "$dbPath SHA256 一致" }
                    } else { Bad "$dbPath 有 SHA256" 'manifest 缺 sha256' }

                    $q = Invoke-BoardQuery -DbPath $dbCopy -ReadOnly $false
                    if (-not $q) {
                        Bad "$dbPath integrity_check" '无法打开（node:sqlite / python 都不可用，不能假装通过）'
                    } else {
                        if ($q.integrity -eq 'ok') { Ok "$dbPath integrity_check=ok" }
                        else { Bad "$dbPath integrity_check" "$($q.integrity)" }

                        if ($null -ne $meta.userVersion) {
                            if ([int64]$meta.userVersion -ne [int64]$q.userVersion) { Bad "$dbPath user_version 一致" "manifest=$($meta.userVersion) 实际=$($q.userVersion)" }
                            else { Ok "$dbPath user_version 一致" "$($q.userVersion)" }
                        }
                        if ($meta.tables) {
                            foreach ($tProp in $meta.tables.PSObject.Properties) {
                                $t = $tProp.Name
                                $want = $tProp.Value
                                if ($null -eq $want) { continue }
                                $got = $null
                                if ($q.tables) { $got = $q.tables.$t }
                                if ($null -eq $got) { Bad "$dbPath 表 $t 行数与快照一致" "库里没有 $t 表" }
                                elseif ([int64]$want -ne [int64]$got) { Bad "$dbPath 表 $t 行数与快照一致" "manifest=$want 实际=$got" }
                                else { Ok "$dbPath 表 $t 行数与快照一致" "$got" }
                            }
                        }
                    }
                }
            }

        } finally { $zip.Dispose() }

        $zipByLeaf[$leaf] = $p
    }

    # ── 3) 完整性：清单声明的组件必须齐全（缺 bots.zip → FAIL，不再"跳过"）──
    foreach ($required in @('world', 'bots')) {
        if ($kindSeen.ContainsKey($required)) { Ok "备份含 $required 组件" }
        else { Bad "备份含 $required 组件" "manifest 里没有任何 kind=$required 的条目 —— 这类缺失以前会被静默跳过" }
    }

    # 双 bots 目录（根 bots/ 与 mindcraft/bots/）会让人恢复到错库：只认唯一真相 mindcraft/bots
    $botsEntries = @($entries | Where-Object { $_.kind -eq 'bots' })
    foreach ($be in $botsEntries) {
        if ($be.source -eq 'mindcraft/bots') { Ok '任务板/记忆来自唯一真相 mindcraft/bots' $be.source }
        else { Bad '任务板/记忆来自唯一真相 mindcraft/bots' "source=$($be.source) —— 恢复到错目录会让机器人和任务板读到另一份（旧的）数据" }
    }
    if ($manifest.botsSource) {
        if ($manifest.botsSource.canonical -eq 'mindcraft/bots') { Ok 'manifest 声明了 bots 唯一真相' $manifest.botsSource.canonical }
        else { Bad 'manifest 声明了 bots 唯一真相' "canonical=$($manifest.botsSource.canonical)" }
        if ($manifest.botsSource.legacy -and $manifest.botsSource.legacy.exists) {
            Info ("遗留目录 {0} 未纳入备份：{1}" -f $manifest.botsSource.legacy.path, $manifest.botsSource.legacy.note)
        }
    } else {
        Bad 'manifest 声明了 bots 唯一真相' '缺 botsSource 段'
    }

    $components = @($manifest.components)
    if ($components.Count -eq 0) {
        Bad 'manifest 声明了组件清单' 'components 为空，无法判断"该有的都有没有"'
    } else {
        foreach ($c in $components) {
            if ($zipByLeaf.ContainsKey($c)) { Ok "组件 $c 有对应压缩包" }
            else { Bad "组件 $c 有对应压缩包" "components 声明了 $c，但 entries 里没有 $c.zip" }
        }
    }
    foreach ($s in @($manifest.skipped)) {
        if (-not $s -or -not $s.name) { continue }
        if ($zipByLeaf.ContainsKey($s.name)) {
            Bad "skipped 组件 $($s.name) 不在备份里" 'manifest 既说跳过又说备份了，自相矛盾'
        }
    }

    # ── 3.5) 世界维度：缺主世界必判失败 + 路径必须对得上当前布局（★ P0）──
    # 背景：11/19、11/20 两份备份 components=[bots,server-config]，三个世界全在 skipped 里，
    # 而当时**没有任何一条断言**说这是错的（只有 kind 检查，世界压根没进 entries）。
    # 现在多一层：新备份必须在 manifest.worldDimensions 里逐个维度写清"解析到哪、进没进包"，
    # 校验拿它与当前布局、与 entries[].sourceAbs 三方对齐 —— 对不上就是 FAIL。
    if ($manifest.status -eq 'failed') {
        Bad '这份备份不是失败记录' 'manifest.status=failed —— 这是 backup-world.ps1 的失败记录（不是备份）'
    }
    $worldDimLogical = [ordered]@{
        world         = 'serverWorld'
        world_nether  = 'serverWorldNether'
        world_the_end = 'serverWorldEnd'
    }
    if ($manifest.worldDimensions -and @($manifest.worldDimensions).Count -gt 0) {
        $dims = @($manifest.worldDimensions)
        $includedDims = @($dims | Where-Object { $_.included } | ForEach-Object { [string]$_.name })

        if (@($dims | Where-Object { [string]$_.name -eq 'world' -and $_.required -eq $true }).Count -ge 1) {
            Ok 'worldDimensions 把主世界列为必需' 'world'
        } else {
            Bad 'worldDimensions 把主世界列为必需' 'worldDimensions 里没有 required=true 的 world —— 闸门定义丢了'
        }

        foreach ($d in $dims) {
            $name = [string]$d.name
            $logical = [string]$d.logicalName
            # 表是「维度目录名 → repo_paths 逻辑名」，所以按**维度名**查，再核对 manifest 写的逻辑名
            if ($worldDimLogical.Contains($name)) {
                $expectLogical = [string]$worldDimLogical[$name]
                if ($logical -eq $expectLogical) {
                    Ok "维度 $name 的逻辑名与布局表一致" $logical
                } else {
                    Bad "维度 $name 的逻辑名与布局表一致" "manifest.logicalName=$logical 期望=$expectLogical"
                }
                $nowAbs = Get-RepoPath $expectLogical -Root $root
                if ([string]$d.absolute -eq [string]$nowAbs) {
                    Ok "维度 $name 记录的绝对路径与当前布局一致" $d.absolute
                } else {
                    Warn "维度 $name 的来源路径与当前机器不同" ("manifest=$($d.absolute) 当前布局=$nowAbs，恢复目标由当前布局决定")
                }
            } else {
                Bad "维度 $name 是已知的维度名" "manifest 里有布局表不认识的维度 '$name'（只应该有 world/world_nether/world_the_end）"
            }

            if ($d.required -eq $true -and $d.included -ne $true) {
                Bad "必需维度 $name 已进包" ("included=false，reason=$($d.reason) —— 这类『少一个维度』的备份以前会被当成成功")
            }
            if ($d.included -eq $true) {
                if ($zipByLeaf.ContainsKey($name)) { Ok "维度 $name 有对应压缩包" }
                else { Bad "维度 $name 有对应压缩包" 'manifest 说 included=true，但 entries 里没有它的 zip' }
            }
        }

        # 包里的 world 条目到底来自哪个目录，必须与维度记录逐字一致
        foreach ($e in @($entries | Where-Object { $_.kind -eq 'world' })) {
            $leafName = ([string]$e.name) -replace '\.zip$', ''
            $dim = @($dims | Where-Object { [string]$_.name -eq $leafName })[0]
            if (-not $dim) {
                Bad "world 条目 $($e.name) 出现在维度清单里" 'entries 有它，worldDimensions 没有 —— 两个来源表不一致'
            } elseif ([string]$e.sourceAbs -ne [string]$dim.absolute) {
                Bad "world 条目 $($e.name) 来源与维度记录一致" "entry.sourceAbs=$($e.sourceAbs) dimension.absolute=$($dim.absolute)"
            } else {
                Ok "world 条目 $($e.name) 来源与维度记录一致" $e.sourceAbs
            }
        }

        # 主世界压缩包里必须真有 level.dat（空壳/错目录挡在闸门那边，这里复核产物）
        if ($zipByLeaf.ContainsKey('world')) { Ok '主世界维度已进包（world.zip 存在）' }
        else { Bad '主世界维度已进包（world.zip 存在）' '没有 world.zip —— 这份备份恢复出来是空服' }
    } else {
        Warn '备份记录了世界维度路径（worldDimensions）' '旧格式备份没有这个字段 —— 只能靠 components 判断"有没有世界"；新备份（t1/P0 之后）必须带 worldDimensions'
    }

    if ($manifest.serverRoot) {
        $nowServer = Get-RepoPath 'server' -Root $root
        if ([string]$manifest.serverRoot -eq [string]$nowServer) {
            Ok 'serverRoot 与当前布局一致' $manifest.serverRoot
        } else {
            Warn 'serverRoot 与当前布局一致' "manifest=$($manifest.serverRoot) 当前=$nowServer（跨机器/换盘备份属正常，仅提示）"
        }
    }

    if ($manifest.excluded -and @($manifest.excluded).Count -gt 0) {
        $ex = (@($manifest.excluded) | ForEach-Object { "$($_.files)×$($_.pattern)" }) -join '; '
        Ok '排除项已显式记录' $ex
    }
} finally {
    Remove-Item $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
}

# ── 4) 结论 ─────────────────────────────────────────────────────────
Write-Host ''
Write-Host ("校验模式：{0}" -f $(if ($Deep) { 'Deep —— 整包 SHA256 + 库副本 SHA256（逐字节）' } else { '抽样 —— 抽样条目 SHA256 + 清单摘要 + 库 integrity_check；整包 SHA256 已跳过（逐字节请加 -Deep）' })) -ForegroundColor DarkGray
if ($script:fail -eq 0) {
    Write-Host "ALL PASS: $script:pass 项通过，0 失败（$($script:warn) 项警告）" -ForegroundColor Green
    Write-Host ''
    Write-Host '恢复步骤（**确认服务器已停**再执行，本脚本不代做）：'
    Write-Host '  1) 关服（scripts\stop-panel.ps1）并确认 java 进程已退出'
    $restoreServer = Get-RepoPath 'server' -Root $root
    Write-Host ("  2) 将 $restoreServer 下的现有 world* 目录改名留底")
    Write-Host ("  3) 解压备份里的 world*.zip 到 $restoreServer")
    Write-Host '  4) 解压 bots.zip 到 mindcraft\，任务板使用包内 SQLite 快照，勿混入恢复前的旧 -wal 或 -shm 文件'
    Write-Host '  5) 启动并检查日志里没有 chunk/level 相关报错'
    exit 0
} else {
    Write-Host "HAS FAILURES: $script:pass 项通过，$script:fail 项失败（$($script:warn) 项警告）" -ForegroundColor Red
    exit 1
}

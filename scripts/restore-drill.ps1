<#
.SYNOPSIS
    恢复演练：证明"备份真的能恢复"（OPS-012 / R4 审计 A2 §5，用户优先级 ② 的核心交付）。

.DESCRIPTION
    为什么需要这个脚本：
      审计的结论不是"没备份"，而是"**恢复能力尚无验证证据**"。有 zip 不等于能恢复 ——
      可能缺 region、level.dat 坏、板库丢了 WAL 里的行、名字对但内容空。
      这个脚本把"能恢复"跑成一条可重复的命令：解压 → 起一台隔离服务端 → 15 条断言 → PASS/FAIL + 证据文件。

    安全边界（重要）：
      · **绝不写 server/ 与 backups/**：所有产物都在 `data/tmp/drill-<时间戳>/` 里（经
        scripts/lib/repo_paths.ps1 的 tmp 解析；t2 之前写的是 `<repo>/tmp/`，属 11-16 旧布局残留），
        骨架（server.jar / libraries / versions / cache）是从 data/server **只读复制**过去的；
      · 隔离端口：Minecraft `25567`、RCON `25568`，与主服（25565 / 25575）互不干扰；
      · 演练用的 server.properties 由本脚本生成（独立世界目录、online-mode=false），不读也不改主服配置；
      · 结束时（含失败/异常路径）一定把 java 进程收掉，不会留下孤儿服占端口。

    15 条断言：
       1  manifest 可读且 schemaVersion>=3（v3 才有来源与计数）
       2  每个压缩包的字节与 SHA256 与 manifest 相等（坏包当场暴露）
       3  每个世界的 region/*.mca 数量与 manifest 相等
       4  每个世界的 playerdata/*.dat 数量与 manifest 相等
       5  每个 .mca 头部可解析（扇区表 4096B、至少 1 个 chunk 偏移非 0）
       6  每个世界的 level.dat 解压后首字节是 0x0a（TAG_Compound）
       7  任务板 board.sqlite integrity_check = ok
       8  任务板 jobs / claims / shared 行数与 manifest 快照相等
       9  每个 bot 的 memory.json 都能 JSON.parse
      10  隔离服启动日志出现 `Done (`
      11  启动日志里 ERROR 数为 0（离线网络噪音可显式豁免，见 -StrictErrors）
      12  RCON `stop` 之后日志出现 `All chunks are saved` / `All dimensions are saved`
     13  server.properties 来自备份（特征键在、演练口令已注入），不是合成基线
     14  插件目录与配置从备份还原（≥90% 条目）
     15  server-config.zip 按包内契约剥离 Leaf 前缀落位（内容与包内条目逐字节相同）

    失败时明确指出是第几条断言红了，并把证据（报告 + 日志）留在演练目录里。

.PARAMETER BackupDir
    要演练的备份目录；默认取 backups/ 下**最新**一个含 manifest.json 的 world-*。

.PARAMETER Port
    隔离服端口（默认 25567）。

.PARAMETER RconPort
    隔离服 RCON 端口（默认 25568）。

.PARAMETER TimeoutSec
    等待 `Done (` 的上限秒数（默认 240）。

.PARAMETER KeepArtefacts
    保留整个演练目录（含 225MB 骨架与还原出来的世界）。默认只保留 report.json / report.md / latest.log。

.PARAMETER StrictErrors
    严格模式：不加任何豁免，日志里出现任何 ERROR 都判 11 红。

.PARAMETER JavaPath
    指定 java.exe；默认在 `<repo>/.tools/jdk-*/bin/java.exe` 里找，其次 PATH。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\restore-drill.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\restore-drill.ps1 -BackupDir backups\world-20261108-034843 -KeepArtefacts

.NOTES
    退出码：0 = 15 条全 PASS；1 = 有 FAIL（含前置条件不满足）。
#>
[CmdletBinding()]
param(
    [string]$BackupDir,
    [int]$Port = 25567,
    [int]$RconPort = 25568,
    [int]$TimeoutSec = 240,
    [switch]$KeepArtefacts,
    [switch]$StrictErrors,
    [string]$JavaPath
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

# RCON 只有一份实现（scripts/lib/rcon.ps1）：auth 正文=密码、且必须校验应答。
. (Join-Path $PSScriptRoot 'lib/rcon.ps1')
# 包内路径契约（"每个条目带一层 Leaf 前缀"、恢复 server-config 时剥掉它）也只有一份实现：
# scripts/lib/zip_layout.ps1（写入侧 backup-world.ps1 与恢复侧本脚本共用，避免两套判据）。
# R8 #3：原来这里用 ExtractToDirectory($zip, $drillRoot) 直接解，server-config/ 前缀没剥 ⇒
#        配置落到 drill/server-config/...，而脚本读 drill/server/server.properties —— 读到的是
#        下面自己合成的最小配置，备份那份从未被使用（"来源=备份"是假断言）。
. (Join-Path $PSScriptRoot 'lib/zip_layout.ps1')
# ★ R8 #13：服务端 jar 的定位也只有一份判据（scripts/lib/server_jar.ps1）：
#   provision 从零供给产出的是 server/server.jar，正式启动入口（start-panel）也只认它；
#   本脚本原来只查 paper-1.21.8-60.jar / paper-*.jar ⇒ 从零供给的机器上演练根本找不到 jar。
$jarLib = Join-Path $PSScriptRoot 'lib/server_jar.ps1'
if (-not (Test-Path -LiteralPath $jarLib)) { throw "缺少服务端 jar 判据库：$jarLib" }
. $jarLib
# ★ R8 #6：任务板"哪一份是当前世界"的判据同样只有一份（scripts/lib/board_paths.ps1）。
$boardLib = Join-Path $PSScriptRoot 'lib/board_paths.ps1'
if (-not (Test-Path -LiteralPath $boardLib)) { throw "缺少板库路径判据库：$boardLib" }
. $boardLib
# ★ t2（2026-11-20）：**恢复演练也必须走唯一布局真源**（scripts/lib/repo_paths.ps1）。
#   以前骨架是按 `Join-Path $root "server/<sub>"` 复制的 —— 11-16 目录整理把运行目录搬到
#   data/server/ 之后，那行指向不存在的 <repo>/server，于是 libraries/versions/cache
#   **一个都没拷进演练目录**；而 paper 的 jar 没有这些根本起不来。
#   结果就是演练会以"缺 libraries"这种**假原因**失败，看起来像"备份不可恢复"。
#   这与 t1 修的是同一类缺陷（仓库布局只有一份真源，谁也不许自己拼）。
$pathsLib = Join-Path $PSScriptRoot 'lib/repo_paths.ps1'
if (-not (Test-Path -LiteralPath $pathsLib)) { throw "缺少路径布局库：$pathsLib" }
. $pathsLib
# repo_paths.ps1 是库、自带 Set-StrictMode -Version Latest；dot-source 会带进本脚本作用域，
# 而本脚本要读可能不存在的 JSON/报告字段（严格模式下会抛）。就地关回去。
Set-StrictMode -Off
# ★ 服务端"在不在跑"的唯一判据（scripts/lib/server_proc.ps1）：演练前先证明服务端已停。
$procLib = Join-Path $PSScriptRoot 'lib/server_proc.ps1'
if (-not (Test-Path -LiteralPath $procLib)) { throw "缺少进程判据库：$procLib" }
. $procLib
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
# 骨架源 = 真实服务端运行目录（只读复制，绝不写它）
$realServerDir = Get-RepoPath 'server' -Root $root
# 演练产物目录 = 布局里的 tmp（data/tmp），**不在**真实存档路径下
$drillBaseDir = Get-RepoPath 'tmp' -Root $root
if (-not (Test-Path -LiteralPath $drillBaseDir)) { New-Item -ItemType Directory -Force -Path $drillBaseDir | Out-Null }
$drillRoot = Join-Path $drillBaseDir "drill-$stamp"
$serverDir = Join-Path $drillRoot 'server'
$rconPass = 'drill-' + [guid]::NewGuid().ToString('n').Substring(0, 12)

$script:results = New-Object System.Collections.Generic.List[object]
# R8 #3：新增断言 15（server-config.zip 的包内路径契约），条数必须同步，否则 verdict 恒 FAIL
$script:expectedAssertions = 15
$script:ignored = New-Object System.Collections.Generic.List[object]
$script:javaProc = $null
$script:javaKilled = $false
# R8 #3：server-config.zip 的解压报告与"契约事实"快照（断言 15 用）。
# 必须在这里初始化：断言 15 要在"没有 config 组件"时也能安全判定。
$script:cfgExtract = $null
$script:cfgFacts = $null

function Write-Step([string]$m) { Write-Host "==> $m" -ForegroundColor Cyan }
function Write-Info([string]$m) { Write-Host "    $m" -ForegroundColor DarkGray }

function Add-Result([int]$id, [string]$name, [bool]$ok, [string]$detail = '') {
    # 断言结果统一收集：控制台 + 报告都用它，失败时能一眼看出是第几条
    $status = 'PASS'
    if (-not $ok) { $status = 'FAIL' }
    $script:results.Add([pscustomobject]@{ id = $id; name = $name; status = $status; detail = $detail })
    if ($ok) { Write-Host ("PASS #{0,-2} {1} {2}" -f $id, $name, $detail) -ForegroundColor Green }
    else { Write-Host ("FAIL #{0,-2} {1} {2}" -f $id, $name, $detail) -ForegroundColor Red }
}

function Test-PortFree([int]$p) {
    try {
        $l = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $p)
        $l.Start(); $l.Stop()
        return $true
    } catch { return $false }
}

# ── SQLite 只读查询（node:sqlite 优先，python 兜底）──────────────────
function Invoke-SqliteQuery([string]$DbPath, [string[]]$Tables) {
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('drill-sql-' + [guid]::NewGuid().ToString('n').Substring(0, 8))
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    try {
        $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
        if ($nodeCmd) {
            $js = Join-Path $tmp 'q.js'
            $code = @'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[2], { readOnly: true });
const ic = db.prepare('PRAGMA integrity_check').all().map(r => Object.values(r)[0]).join(';');
const uv = db.prepare('PRAGMA user_version').get().user_version;
const tables = {};
for (const t of (process.argv[3] || '').split(',').filter(Boolean)) {
  try { tables[t] = db.prepare('select count(*) as c from "' + t + '"').get().c; } catch (e) { tables[t] = null; }
}
console.log(JSON.stringify({ integrity: ic, userVersion: uv, tables }));
db.close();
'@
            Set-Content -LiteralPath $js -Value $code -Encoding UTF8
            $out = & $nodeCmd.Path $js $DbPath (($Tables) -join ',') 2>$null
            if ($LASTEXITCODE -eq 0 -and $out) { return ($out | Out-String | ConvertFrom-Json) }
        }
        $pyCmd = Get-Command python -ErrorAction SilentlyContinue
        if ($pyCmd) {
            $py = Join-Path $tmp 'q.py'
            $code = @'
import json, sqlite3, sys
c = sqlite3.connect('file:' + sys.argv[1].replace('\\', '/') + '?mode=ro', uri=True)
out = {'integrity': ';'.join(r[0] for r in c.execute('pragma integrity_check')),
       'userVersion': c.execute('pragma user_version').fetchone()[0], 'tables': {}}
for t in [x for x in sys.argv[2].split(',') if x]:
    try:
        out['tables'][t] = c.execute('select count(*) from "' + t + '"').fetchone()[0]
    except Exception:
        out['tables'][t] = None
print(json.dumps(out))
c.close()
'@
            Set-Content -LiteralPath $py -Value $code -Encoding UTF8
            $out = & $pyCmd.Path $py $DbPath (($Tables) -join ',') 2>$null
            if ($LASTEXITCODE -eq 0 -and $out) { return ($out | Out-String | ConvertFrom-Json) }
        }
        return $null
    } finally { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
}

# ── RCON：见 scripts/lib/rcon.ps1（dot-source 在上面）──────────────
function Get-JavaExe {
    if ($JavaPath -and (Test-Path -LiteralPath $JavaPath)) { return (Resolve-Path -LiteralPath $JavaPath).Path }
    $tools = Join-Path $root '.tools'
    if (Test-Path -LiteralPath $tools) {
        $cand = Get-ChildItem $tools -Directory -Filter 'jdk-*' -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending | Select-Object -First 1
        if ($cand) {
            $exe = Join-Path $cand.FullName 'bin/java.exe'
            if (Test-Path -LiteralPath $exe) { return $exe }
        }
    }
    $cmd = Get-Command java -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Path }
    return $null
}

function Stop-DrillJava {
    if ($script:javaProc -and -not $script:javaProc.HasExited) {
        try {
            $null = Invoke-RconCommandWithRetry -Password $rconPass -Port $RconPort -Command 'stop' -Attempts 2 -DelayMs 500
            if (-not $script:javaProc.WaitForExit(30000)) {
                Write-Host '    收尾：java 未在 30s 内退出，强制结束' -ForegroundColor Yellow
                $script:javaProc.Kill()
                $script:javaKilled = $true
            }
        } catch {
            try { $script:javaProc.Kill(); $script:javaKilled = $true } catch { }
        }
    }
}

function Write-Report {
    # ★ R6 #47（2026-11-10）：**先把 Java 侧证据收进 logs/，再写报告**。
    #
    #   原状：`$bootOut/$bootErr` 建在 $serverDir（= drill-*/server/boot.out），
    #   而收尾只把 `server/logs/*` 拷到 `drill/logs/`、随后删掉整个骨架。
    #   于是**最需要证据的"起服失败"场景**里，Java 的堆栈正好被删掉；
    #   而 report.json 的 evidence.javaOut 写的是 'logs/boot.out' —— 这个路径从来不存在。
    #   用户拿到的是"断言 10 FAIL + 超时"，没有任何 Java 侧报错。
    #
    #   现在：写报告前无条件把 boot.out/boot.err 复制进 drill/logs/（存在才拷）。
    #   报告里的路径因此是真的；-KeepArtefacts 与否都不影响。
    $logDir = Join-Path $drillRoot 'logs'
    if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Force -Path $logDir | Out-Null }
    foreach ($n in @('boot.out', 'boot.err')) {
        $srcBoot = Join-Path $serverDir $n
        $dstBoot = Join-Path $logDir $n
        if ((Test-Path -LiteralPath $srcBoot) -and -not (Test-Path -LiteralPath $dstBoot)) {
            try { Copy-Item -LiteralPath $srcBoot -Destination $dstBoot -Force -ErrorAction Stop } catch { }
        }
    }
    # ★ 同一类问题的第二处（本次实测发现）：latest.log 此时也还在 server/logs/，
    #   而报告用 Test-Path drill/logs/latest.log 判断 ⇒ 明明起服成功，evidence.serverLog
    #   仍写「（未起服）」。证据字段撒谎比缺字段更糟，所以一并在写报告前收进来。
    $srvLogs = Join-Path $serverDir 'logs'
    if (Test-Path -LiteralPath $srvLogs) {
        try { Copy-Item (Join-Path $srvLogs '*') -Destination $logDir -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    }

    $passed = @($script:results | Where-Object { $_.status -eq 'PASS' }).Count
    $failed = @($script:results | Where-Object { $_.status -eq 'FAIL' }).Count
    # ★ OPS-14（2026-11-15）：verdict 有**两个**条件（0 失败 **且** 断言条数正好等于期望），
    #   而退出码以前只看 $failed。两者会分叉：将来若新增/条件跳过断言，就会得到
    #   report.json 里 verdict=FAIL 但进程 exit 0 —— "证据文件"与"退出码"互相矛盾，
    #   事后无法判断该信哪个。现在退出码**由 verdict 单一决定**（见文件末尾），
    #   并且报告里显式写出「期望 N 条 / 实际 M 条」，让缺口一眼可见。
    $expectedN = [int]$script:expectedAssertions
    $actualN = [int]$script:results.Count
    $report = [ordered]@{
        createdAt   = (Get-Date).ToString('o')
        backupDir   = $script:resolvedBackup
        drillDir    = $drillRoot
        ports       = [ordered]@{ server = $Port; rcon = $RconPort }
        summary     = [ordered]@{
            pass              = $passed
            fail              = $failed
            total             = $actualN
            expected          = $expectedN
            actual            = $actualN
            assertionsMatched = ($actualN -eq $expectedN)
        }
        verdict     = $(if ($failed -eq 0 -and $actualN -eq $expectedN) { 'PASS' } else { 'FAIL' })
        assertions  = $script:results.ToArray()
        ignoredNetworkErrors = $script:ignored.ToArray()
        evidence    = [ordered]@{
            serverLog = $(if (Test-Path (Join-Path $drillRoot 'logs/latest.log')) { 'logs/latest.log' } else { '（未起服）' })
            javaOut   = $(if (Test-Path (Join-Path $drillRoot 'logs/boot.out')) { 'logs/boot.out' } else { '（未起服）' })
        }
    }
    $jsonPath = Join-Path $drillRoot 'report.json'
    [System.IO.File]::WriteAllText($jsonPath, ($report | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding($false)))

    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add("# 恢复演练报告 $((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))")
    $lines.Add('')
    $lines.Add("- 备份：``$($script:resolvedBackup)``")
    $lines.Add("- 演练目录：``$drillRoot``")
    $lines.Add("- 端口：server=$Port rcon=$RconPort")
    # ★ OPS-14：报告里显式写「期望 N 条 / 实际 M 条」。用 -f 拼装（Windows PowerShell 5.1
    #   不接受"双引号串里嵌 $( ) 再嵌单引号串"的写法，那会报 "string is missing the terminator"）。
    $mismatchNote = ''
    if ($actualN -ne $expectedN) { $mismatchNote = ' ← 条数不符，这就是 FAIL 的原因' }
    $lines.Add(("- 结论：**{0}**（PASS {1} / FAIL {2}；断言 **期望 {3} 条 / 实际 {4} 条**{5}）" -f `
                $report.verdict, $passed, $failed, $expectedN, $actualN, $mismatchNote))
    $lines.Add('')
    $lines.Add('| # | 断言 | 结果 | 证据 |')
    $lines.Add('|---|---|---|---|')
    foreach ($r in $script:results) {
        $d = ($r.detail -replace '\|', '/')
        $lines.Add("| $($r.id) | $($r.name) | $($r.status) | $d |")
    }
    if ($script:ignored.Count -gt 0) {
        $lines.Add('')
        $lines.Add('## 被豁免的离线网络噪音')
        foreach ($i in $script:ignored) { $lines.Add("- " + ($i -replace '`', "'")) }
    }
    $mdPath = Join-Path $drillRoot 'report.md'
    [System.IO.File]::WriteAllText($mdPath, (($lines -join "`r`n") + "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
    return @{ json = $jsonPath; md = $mdPath; pass = $passed; fail = $failed; verdict = [string]$report.verdict; expected = $expectedN; actual = $actualN }
}

# ════════════════════════════════════════════════════════════════════
# 前置：找备份 / 找 java / 端口 / 空间
# ════════════════════════════════════════════════════════════════════
$resolved = $null
if ($BackupDir) {
    $cand = $BackupDir
    if (-not [System.IO.Path]::IsPathRooted($cand)) { $cand = Join-Path $root $cand }
    if (Test-Path -LiteralPath $cand) { $resolved = (Resolve-Path -LiteralPath $cand).Path }
} else {
    $bk = Join-Path $root 'data/backups'
    $cand = @(Get-ChildItem $bk -Directory -Filter 'world-*' -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -notlike '*.partial' -and (Test-Path (Join-Path $_.FullName 'manifest.json')) } |
            Sort-Object LastWriteTime -Descending)
    if ($cand.Count -gt 0) { $resolved = $cand[0].FullName }
}
$script:resolvedBackup = $resolved

if (-not $resolved) {
    Write-Host 'FAIL 前置：找不到可演练的备份目录（需要含 manifest.json 的 world-*）' -ForegroundColor Red
    exit 1
}

$javaExe = Get-JavaExe
$problems = @()
if (-not $javaExe) { $problems += '找不到 java（.tools/jdk-*/bin/java.exe 或 PATH）' }
if (-not (Test-PortFree $Port)) { $problems += "端口 $Port 已被占用" }
if (-not (Test-PortFree $RconPort)) { $problems += "端口 $RconPort 已被占用" }
$d = Get-PSDrive -Name ([System.IO.Path]::GetPathRoot($root).TrimEnd(':')) -ErrorAction SilentlyContinue
if ($d -and $d.Free -lt 2GB) { $problems += "磁盘剩余不足 2GB（当前 $([math]::Round($d.Free/1GB,1))GB）" }

# ── ★ t2 三条安全前置：演练绝不许碰真存档，也绝不许在服务端运行时开工 ──────
# ① 本项目服务端进程还在跑 ⇒ 拒绝（它正独占 data/server/world* 的 region/*.mca 与 session.lock）
#   ★ 注意：CIM 读不到进程时**不能**说"0 个"（那就是假绿灯）。这里分开记，
#     下面打印的结论会如实写成"进程判据不可用，只靠 session.lock"。
$ownJava = @()
$procCheckOk = $true
$procCheckWhy = ''
try {
    $ownJava = @(Get-OwnServerJava -ProjectRoot $root)
} catch {
    $procCheckOk = $false
    $procCheckWhy = $_.Exception.Message
    $ownJava = @()
}
if ($ownJava.Count -gt 0) {
    $pids = (($ownJava | ForEach-Object { [string]$_.ProcessId }) -join ',')
    $problems += "本项目服务端仍在运行（PID $pids）：先关服（scripts/stop-panel.ps1）再演练 —— 否则隔离服会读到写了一半的存档"
}
# ② 存档 session.lock 被独占 ⇒ 同样拒绝（CIM 不可用时这是唯一可靠判据）
foreach ($dimName in @('serverWorld', 'serverWorldNether', 'serverWorldEnd')) {
    $dimDir = Get-RepoPath $dimName -Root $root
    $lockPath = Join-Path $dimDir 'session.lock'
    if (Test-FileExclusivelyHeld -Path $lockPath) {
        $problems += "存档仍被占用（$lockPath 被独占）：服务端可能没退干净"
    }
}
# ③ 演练目录必须落在隔离位置：不允许等于/位于真实服务端目录内（防"演练=覆盖真存档"）
$drillFull = [System.IO.Path]::GetFullPath($drillRoot).TrimEnd('\', '/')
$realFull = [System.IO.Path]::GetFullPath($realServerDir).TrimEnd('\', '/')
if ($drillFull -eq $realFull -or $drillFull.StartsWith($realFull + '\') -or $drillFull.StartsWith($realFull + '/')) {
    $problems += "演练目录解析进了真实服务端目录（$drillFull）：拒绝执行（会覆盖真存档）"
}
if (Test-Path -LiteralPath $drillRoot) {
    $problems += "演练目录已存在（$drillRoot）：拒绝在旧产物上覆盖，换一个时间戳或先清理"
}

if ($problems.Count -gt 0) {
    Write-Host 'FAIL 前置条件不满足：' -ForegroundColor Red
    foreach ($p in $problems) { Write-Host "     · $p" -ForegroundColor Yellow }
    exit 1
}

$procNote = $(if ($procCheckOk) { '服务端 java 进程 0 个（Get-OwnServerJava）' } else { "进程判据不可用（CIM：$procCheckWhy）→ 只靠 session.lock 判据" })
Write-Info ("安全前置：{0}；三维度 session.lock 均未被独占；演练目录 {1} 不在真存档目录 {2} 内" -f $procNote, $drillRoot, $realServerDir)

Write-Step "演练备份：$resolved"
Write-Info "演练目录：$drillRoot"
Write-Info "java：$javaExe"

$exitCode = 1
try {
    New-Item -ItemType Directory -Force -Path $drillRoot | Out-Null
    New-Item -ItemType Directory -Force -Path $serverDir | Out-Null

    # ── 断言 1：manifest ────────────────────────────────────────────
    $mf = Join-Path $resolved 'manifest.json'
    $manifest = $null
    if (Test-Path -LiteralPath $mf) {
        try { $manifest = Get-Content -LiteralPath $mf -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $manifest = $null }
    }
    $schema = 0
    if ($manifest -and $null -ne $manifest.schemaVersion) { $schema = [int]$manifest.schemaVersion }
    $ok1 = ($null -ne $manifest) -and ($schema -ge 3) -and (@($manifest.entries).Count -gt 0)
    Add-Result 1 'manifest 可读且 schemaVersion>=3' $ok1 "schemaVersion=$schema entries=$(@($manifest.entries).Count)"
    if (-not $ok1) { throw '断言 1 失败：manifest 不可用，后续断言无意义' }

    $entries = @($manifest.entries)

    # ── 断言 2：每个压缩包字节/SHA256 ───────────────────────────────
    $bad = New-Object System.Collections.Generic.List[string]
    foreach ($e in $entries) {
        $p = Join-Path $resolved $e.name
        if (-not (Test-Path -LiteralPath $p)) { $bad.Add("$($e.name) 不存在"); continue }
        $len = (Get-Item -LiteralPath $p).Length
        if ($null -ne $e.bytes -and [int64]$e.bytes -ne $len) { $bad.Add("$($e.name) 字节不符 manifest=$($e.bytes) 实际=$len"); continue }
        $h = (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash
        if ($h -ne $e.sha256) { $bad.Add("$($e.name) SHA256 不符") }
    }
    Add-Result 2 '每个压缩包字节与 SHA256 与 manifest 相等' ($bad.Count -eq 0) $(if ($bad.Count -eq 0) { "$($entries.Count) 个包全部核对通过" } else { ($bad -join '; ') })
    if ($bad.Count -gt 0) { throw '断言 2 失败：备份包已损坏，停止演练（不浪费时间起服）' }

    # ── 骨架（只读复制 server/ 的运行时，绝不写 server/）────────────
    Write-Step '搭隔离服骨架（只读复制 server.jar/libraries/versions/cache）'
    # ★ R8 #13（2026-11-14）：原来只认 paper-1.21.8-60.jar / paper-*.jar ——
    #   而从零供给（scripts/provision.ps1）统一产出的是 server/server.jar，
    #   正式启动入口（scripts/start-panel.ps1）也只校验 server/server.jar。
    #   于是"刚供给出来的机器"上恢复演练在前置条件就失败；本机恰好还留着 paper-*.jar
    #   会把这个问题完全掩盖（所以断言必须能在"只有 server.jar"时也成立）。
    #   现在用唯一判据 scripts/lib/server_jar.ps1：server.jar 优先 → paper-*.jar 兼容。
    $jarState = Resolve-ServerJar -ServerDir (Join-Path $root 'data/server')
    if (-not $jarState.Ok) { throw ("找不到服务端 jar（server/server.jar 或 paper-*.jar）：" + $jarState.Reason) }
    $jar = $jarState.Path
    Write-Info ("服务端 jar：{0}（按 {1} 选中；正式启动入口认的就是 server.jar）" -f `
            (Split-Path -Leaf $jar), $(if ($jarState.Kind -eq 'server.jar') { 'server.jar 优先' } else { "$($jarState.Kind)-*.jar 兼容回退" }))
    Copy-Item -LiteralPath $jar -Destination (Join-Path $serverDir 'server.jar') -Force
    foreach ($sub in @('libraries', 'versions', 'cache')) {
        # ★ t2：源必须是真实运行目录（data/server），不是 <repo>/server（11-16 之后已不存在）
        $src = Join-Path $realServerDir $sub
        if (Test-Path -LiteralPath $src) {
            Copy-Item -LiteralPath $src -Destination (Join-Path $serverDir $sub) -Recurse -Force
        } else {
            Write-Info ("骨架：$sub 不存在于 $realServerDir（跳过；若 jar 是 paperclip，起服会因缺依赖失败）")
        }
    }
    Set-Content -LiteralPath (Join-Path $serverDir 'eula.txt') -Value 'eula=true' -Encoding ASCII

    $props = @(
        "server-port=$Port",
        'server-ip=127.0.0.1',
        'enable-rcon=true',
        "rcon.port=$RconPort",
        "rcon.password=$rconPass",
        'broadcast-rcon-to-ops=false',
        'online-mode=false',
        'enforce-secure-profile=false',
        'level-name=world',
        'max-players=1',
        'view-distance=4',
        'simulation-distance=4',
        'sync-chunk-writes=true',
        'enable-query=false',
        'spawn-protection=0',
        'motd=restore-drill'
    )
    Set-Content -LiteralPath (Join-Path $serverDir 'server.properties') -Value $props -Encoding ASCII
    # R8 #3：这份是**演练合成的最小配置**，不是原服务器的配置（下面会被备份内容覆盖）。
    # 断言 15 要求"落盘的 server.properties 与包内条目逐字节相同"，
    # 也就是说它必须真被备份覆盖过 —— 判据在 lib 的 Test-ServerConfigPackContract。

    # ── 还原：世界 → server/，bots → drill/ ─────────────────────────
    Write-Step '解压备份（世界 → server/，bots → drill/）'
    Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
    $worldNames = @()
    foreach ($e in $entries) {
        if ($e.kind -eq 'world') { $worldNames += $e.name }
    }
    foreach ($e in $entries) {
        $zipPath = Join-Path $resolved $e.name
        switch ($e.kind) {
            'world' { [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $serverDir) }
            'bots' { [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $drillRoot) }
            # ★ R6 #10（2026-11-10）：原来这两类**根本不解压**（走 default 丢弃），
            #   于是"断言全过"只证明了世界和 bots 能还原，证明不了"原服务器能恢复"。
            #
            # ★ R8 #3（2026-11-14）：补上解压后又发现**解错了地方**。原来的写法是
            #   ExtractToDirectory($zipPath, $drillRoot)，注释（也是错的）声称
            #   "包内路径是 server/... 与 config/..."。实际包内条目一律是 "<Leaf>/<rel>"：
            #       server-config/server/server.properties
            #       server-config/config/backup.json
            #   于是文件落到 drill/server-config/server/... ，而下面读的是
            #   drill/server/server.properties —— 读到的仍是上面合成的最小配置，
            #   备份里的配置**从未被使用**；更糟的是 Test-Path 对该路径恒为真，
            #   "来源=备份"这条断言就被骗成了 PASS。
            #   现按 scripts/lib/zip_layout.ps1 的包内契约剥掉第一段 Leaf：
            #       server-config/server/… → <drill>/server/…
            #       server-config/config/… → <drill>/config/…
            #   旧包（条目不带 Leaf 前缀、直接 server/… config/…）原样保留 —— 两种都不抛。
            'config' {
                $cfgLeaf = [System.IO.Path]::GetFileNameWithoutExtension($e.name)
                $script:cfgExtract = Expand-ZipComponent -ZipPath $zipPath -DestRoot $drillRoot -Leaf $cfgLeaf
                Write-Info ("server-config：{0} 个文件；剥 Leaf 前缀 {1}、旧包原样 {2}、覆盖已存在 {3}、跳过 {4}" -f `
                        $script:cfgExtract.FileCount, $script:cfgExtract.StrippedCount, $script:cfgExtract.LegacyCount, `
                        $script:cfgExtract.Overwritten, $script:cfgExtract.SkippedCount)
                foreach ($sk in @($script:cfgExtract.Skipped)) {
                    Write-Host "    · 跳过条目 $($sk.Entry)：$($sk.Reason)" -ForegroundColor Yellow
                }
                # 立刻取快照（下面就会把端口/口令改回演练值，之后就无法再证明内容来源了）
                $script:cfgFacts = Get-ServerConfigPackFacts -Report $script:cfgExtract -ZipPath $zipPath -DrillRoot $drillRoot
            }
            'plugins' { [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $serverDir) }
            default { }
        }
    }

    # ── 演练环境自己的边界：EULA ────────────────────────────────────
    #   备份里的 eula.txt 是**生产事实**（那台服接受过 EULA），但演练沙箱要不要接受是
    #   本脚本的决定，不能由备份内容决定 —— 否则恢复出来的 eula=false 会让隔离服
    #   直接停在 EULA 提示（断言 10 恒红，且原因看起来像"备份坏了"）。
    #   所以：解压之后再把 eula.txt 归位成 true，并显式说出来（不静默）。
    $eulaPath = Join-Path $serverDir 'eula.txt'
    $eulaFromBackup = $false
    if (Test-Path -LiteralPath $eulaPath) {
        $eulaFromBackup = [bool]((Get-Content -LiteralPath $eulaPath -Raw) -match 'eula\s*=\s*true')
    }
    Set-Content -LiteralPath $eulaPath -Value 'eula=true' -Encoding ASCII
    if (-not $eulaFromBackup) {
        Write-Info 'eula.txt：备份里不是 eula=true（或缺失）⇒ 演练按本脚本边界置为 true'
    }

    # ── 用备份里的 server.properties 作基底，只覆盖"隔离必需"的键 ──
    #   为什么要有这一步：上面 348 行合成的是一份**最小可启动**配置，不是"原服务器的配置"。
    #   备份还原后真正的 server.properties 会覆盖它 —— 但端口/RCON/在线模式必须改回演练口，
    #   否则要么撞生产端口，要么连不回本机。其余键（white-list / view-distance / 各类策略）
    #   一律保留原值，这样断言才能证明"配置真的还原了"。
    $propsPath = Join-Path $serverDir 'server.properties'
    $drillOverride = [ordered]@{
        'server-port'            = "$Port"
        'server-ip'              = '127.0.0.1'
        'enable-rcon'            = 'true'
        'rcon.port'              = "$RconPort"
        'rcon.password'          = $rconPass
        'broadcast-rcon-to-ops'  = 'false'
        'online-mode'            = 'false'
        'enforce-secure-profile' = 'false'
        'level-name'             = 'world'
        'max-players'            = '1'
        'enable-query'           = 'false'
        'motd'                   = 'restore-drill'
    }
    # R8 #3：来源必须由**解压报告**决定，不能只靠 Test-Path ——
    # 合成的最小配置也在同一个路径上，Test-Path 恒为真（这正是原来那条假断言的成因）。
    $propsLandedFromBackup = $false
    if ($script:cfgFacts -and $script:cfgFacts.ZipPropsEntry) { $propsLandedFromBackup = $true }
    $propsFromBackup = $false
    if (Test-Path -LiteralPath $propsPath) {
        $outProps = New-Object System.Collections.Generic.List[string]
        $applied = @{}
        foreach ($line in @(Get-Content -LiteralPath $propsPath -ErrorAction Stop)) {
            if ($line -match '^\s*([A-Za-z0-9._-]+)\s*=') {
                $k = $Matches[1]
                if ($drillOverride.Contains($k)) { $outProps.Add("$k=$($drillOverride[$k])"); $applied[$k] = $true; continue }
            }
            $outProps.Add($line)
        }
        foreach ($k in $drillOverride.Keys) { if (-not $applied.ContainsKey($k)) { $outProps.Add("$k=$($drillOverride[$k])") } }
        Set-Content -LiteralPath $propsPath -Value $outProps -Encoding ASCII
        $propsFromBackup = $propsLandedFromBackup
        if (-not $propsFromBackup) {
            Write-Host '    · 备份包里没有 server/server.properties（或未按契约落位）：下面这份仍是演练合成的基线' -ForegroundColor Yellow
        }
        Write-Info "server.properties：以备份内容为基底，覆盖 $($drillOverride.Count) 个隔离必需键"
    }

    # ── 断言 3/4/5/6：世界内容 ─────────────────────────────────────
    $regionBad = New-Object System.Collections.Generic.List[string]
    $pdBad = New-Object System.Collections.Generic.List[string]
    $mcaBad = New-Object System.Collections.Generic.List[string]
    $nbtBad = New-Object System.Collections.Generic.List[string]

    foreach ($e in $entries) {
        if ($e.kind -ne 'world') { continue }
        $leaf = $e.name.Substring(0, $e.name.Length - 4)
        $wdir = Join-Path $serverDir $leaf
        $counts = $e.counts

        $regions = @()
        if (Test-Path -LiteralPath $wdir) {
            $regions = @(Get-ChildItem $wdir -Recurse -File -Filter '*.mca' -ErrorAction SilentlyContinue |
                    Where-Object { $_.DirectoryName -like '*\region' })
        }
        $wantRegions = 0
        if ($null -ne $counts.regions) { $wantRegions = [int64]$counts.regions }
        if ($regions.Count -ne $wantRegions) {
            $regionBad.Add("$leaf 期望 $wantRegions 个，实际 $($regions.Count) 个")
        }

        $pd = @()
        if (Test-Path -LiteralPath $wdir) {
            $pd = @(Get-ChildItem $wdir -Recurse -File -Filter '*.dat' -ErrorAction SilentlyContinue |
                    Where-Object { $_.DirectoryName -like '*\playerdata' })
        }
        $wantPd = 0
        if ($null -ne $counts.playerdata) { $wantPd = [int64]$counts.playerdata }
        if ($pd.Count -ne $wantPd) { $pdBad.Add("$leaf 期望 $wantPd 个，实际 $($pd.Count) 个") }

        foreach ($m in $regions) {
            if ($m.Length -lt 8192) { $mcaBad.Add("$($m.Name) 只有 $($m.Length)B（<8192）"); continue }
            $fs = [System.IO.File]::OpenRead($m.FullName)
            try {
                $buf = New-Object byte[] 4096
                $nn = $fs.Read($buf, 0, 4096)
            } finally { $fs.Dispose() }
            if ($nn -lt 4096) { $mcaBad.Add("$($m.Name) 扇区表不足 4096B"); continue }
            $nz = 0
            for ($i = 0; $i -lt 1024; $i++) {
                $o = $i * 4
                if ($buf[$o] -ne 0 -or $buf[$o + 1] -ne 0 -or $buf[$o + 2] -ne 0 -or $buf[$o + 3] -ne 0) { $nz++ }
            }
            if ($nz -eq 0) { $mcaBad.Add("$($m.Name) 扇区表全 0（没有 chunk）") }
        }

        $lvl = Join-Path $wdir 'level.dat'
        if (-not (Test-Path -LiteralPath $lvl)) {
            $nbtBad.Add("$leaf 缺 level.dat")
        } else {
            try {
                $in = [System.IO.File]::OpenRead($lvl)
                try {
                    $gz = New-Object System.IO.Compression.GZipStream($in, [System.IO.Compression.CompressionMode]::Decompress)
                    $first = $gz.ReadByte(); $gz.Dispose()
                } finally { $in.Dispose() }
                if ($first -ne 0x0a) { $nbtBad.Add("$leaf level.dat 解压后首字节=$first（应为 10）") }
            } catch { $nbtBad.Add("$leaf level.dat 不是合法 gzip：$($_.Exception.Message)") }
        }
    }
    Add-Result 3 'region/*.mca 数与 manifest 相等' ($regionBad.Count -eq 0) $(if ($regionBad.Count -eq 0) { "世界 $($worldNames.Count) 个维度全部相符" } else { ($regionBad -join '; ') })
    Add-Result 4 'playerdata/*.dat 数与 manifest 相等' ($pdBad.Count -eq 0) $(if ($pdBad.Count -eq 0) { '全部相符' } else { ($pdBad -join '; ') })
    Add-Result 5 '每个 .mca 头部可解析（扇区表+至少 1 chunk）' ($mcaBad.Count -eq 0) $(if ($mcaBad.Count -eq 0) { '全部可解析' } else { (($mcaBad | Select-Object -First 3) -join '; ') })
    Add-Result 6 '每个 level.dat 是合法 gzip/NBT' ($nbtBad.Count -eq 0) $(if ($nbtBad.Count -eq 0) { '首字节均为 0x0a（TAG_Compound）' } else { ($nbtBad -join '; ') })

    # ── 断言 7/8：任务板 ───────────────────────────────────────────
    $botsEntry = @($entries | Where-Object { $_.kind -eq 'bots' }) | Select-Object -First 1
    $boardRel = $null
    $boardMeta = $null
    # ★ R8 #6（2026-11-14）：备份可能带**多个存档**的板库（多存档并存是运行时的正常状态）。
    #   选哪一份不能"多于一个就判错"，也不能猜第一个 —— 判据统一在
    #   scripts/lib/board_paths.ps1（Resolve-DrillBoard），与运行时"当前世界优先"同口径：
    #     ① manifest 的 boardCurrent ② 解压出来的世界 sidecar ③ 唯一候选 ④ 老备份回退旧路径
    $drillBoard = Resolve-DrillBoard -DrillRoot $drillRoot -BotsEntry $botsEntry
    if ($drillBoard.Ok) {
        $boardRel = $drillBoard.Rel
        $boardMeta = $drillBoard.Meta
        if (@($drillBoard.Candidates).Count -gt 1) {
            Write-Info ("任务板：manifest 里有 {0} 个存档的板库（{1}），按当前世界选中 {2}" -f `
                    @($drillBoard.Candidates).Count, (@($drillBoard.Candidates) -join ', '), $boardRel)
        }
        if ($drillBoard.UsedFallback) {
            Write-Info '任务板：manifest 没有 databases 记录（老备份）⇒ 按旧路径 bots/_board/board.sqlite 校验'
        }
    } else {
        Add-Result 7 '任务板 integrity_check=ok' $false ("无法判定该用哪个板库：" + $drillBoard.Reason)
        Add-Result 8 '任务板 jobs/claims/shared 行数与 manifest 相等' $false '板库不唯一且解不出当前世界'
    }
    if ($boardRel) {
        $boardFile = Join-Path $drillRoot ($boardRel -replace '/', '\')

        if (-not (Test-Path -LiteralPath $boardFile)) {
            Add-Result 7 '任务板 integrity_check=ok' $false ("解压后找不到 " + $boardRel)
            Add-Result 8 '任务板 jobs/claims/shared 行数与 manifest 相等' $false '板库缺失'
        } else {
            $q = Invoke-SqliteQuery -DbPath $boardFile -Tables @('jobs', 'claims', 'shared')
            if (-not $q) {
                Add-Result 7 '任务板 integrity_check=ok' $false '无法打开（node:sqlite / python 都不可用）'
                Add-Result 8 '任务板 jobs/claims/shared 行数与 manifest 相等' $false '无法查询'
            } else {
                Add-Result 7 '任务板 integrity_check=ok' ($q.integrity -eq 'ok') "integrity=$($q.integrity) user_version=$($q.userVersion)"
                $rowBad = New-Object System.Collections.Generic.List[string]
                if ($boardMeta -and $boardMeta.tables) {
                    foreach ($tp in $boardMeta.tables.PSObject.Properties) {
                        $t = $tp.Name
                        $want = $tp.Value
                        $got = $null
                        if ($q.tables) { $got = $q.tables.$t }
                        if ($null -eq $want) { continue }
                        if ($null -eq $got) { $rowBad.Add("$t 表不存在") }
                        elseif ([int64]$want -ne [int64]$got) { $rowBad.Add("$t 期望 $want 实际 $got") }
                    }
                } else {
                    $rowBad.Add('manifest 没记录行数基准')
                }
                $detail = @($boardMeta.tables.PSObject.Properties | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ' '
                Add-Result 8 '任务板 jobs/claims/shared 行数与 manifest 相等' ($rowBad.Count -eq 0) $(if ($rowBad.Count -eq 0) { $detail } else { ($rowBad -join '; ') })
            }
        }
    }

    # ── 断言 9：机器人记忆可解析 ───────────────────────────────────
    $memBad = New-Object System.Collections.Generic.List[string]
    $memCount = 0
    $botsDir = Join-Path $drillRoot 'bots'
    if (Test-Path -LiteralPath $botsDir) {
        foreach ($f in @(Get-ChildItem $botsDir -Recurse -File -Filter 'memory.json' -ErrorAction SilentlyContinue)) {
            $memCount++
            try { $null = Get-Content -LiteralPath $f.FullName -Raw -Encoding UTF8 | ConvertFrom-Json }
            catch { $memBad.Add("$($f.FullName.Substring($botsDir.Length + 1)) 解析失败") }
        }
    }
    Add-Result 9 '每个 bot 的 memory.json 可 JSON 解析' ($memBad.Count -eq 0 -and $memCount -gt 0) $(if ($memBad.Count -eq 0) { "$memCount 个全部可解析" } else { (($memBad | Select-Object -First 3) -join '; ') })

    # ── 起服 ───────────────────────────────────────────────────────
    Write-Step "启动隔离服（端口 $Port / RCON $RconPort）"
    $emptyIn = Join-Path $drillRoot 'stdin.empty'
    Set-Content -LiteralPath $emptyIn -Value '' -Encoding ASCII
    $bootOut = Join-Path $serverDir 'boot.out'
    $bootErr = Join-Path $serverDir 'boot.err'
    $script:javaProc = Start-Process -FilePath $javaExe `
        -ArgumentList @('-Xms1G', '-Xmx2G', '-Dterminal.jline=false', '-Dterminal.ansi=false', '-jar', 'server.jar', 'nogui') `
        -WorkingDirectory $serverDir -RedirectStandardOutput $bootOut -RedirectStandardError $bootErr `
        -RedirectStandardInput $emptyIn -PassThru -WindowStyle Hidden
    Write-Info "java pid=$($script:javaProc.Id)"

    $latest = Join-Path $serverDir 'logs\latest.log'
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $done = $false
    while ($sw.Elapsed.TotalSeconds -lt $TimeoutSec) {
        Start-Sleep -Milliseconds 500
        if ($script:javaProc.HasExited) { break }
        if (Test-Path -LiteralPath $latest) {
            try { $t = Get-Content -LiteralPath $latest -Raw -ErrorAction Stop } catch { $t = '' }
            if ($t -match 'Done \(') { $done = $true; break }
        }
    }
    $bootSec = [math]::Round($sw.Elapsed.TotalSeconds, 1)
    $sw.Stop()
    if ($done) { Start-Sleep -Seconds 2 }   # RCON 线程在 Done 之后才稳定接受连接

    # ── 断言 10：Done ( ────────────────────────────────────────────
    Add-Result 10 '启动日志出现 Done (' $done $(if ($done) { "${bootSec}s" } else { "超时 ${TimeoutSec}s（java 是否已退出=$($script:javaProc.HasExited)）" })

    # ── 断言 11：ERROR 数 ──────────────────────────────────────────
    $logText = ''
    if (Test-Path -LiteralPath $latest) { $logText = Get-Content -LiteralPath $latest -Raw }
    $errLines = @([regex]::Matches($logText, '(?m)^[^\r\n]*\[[^\]]*ERROR\][^\r\n]*') | ForEach-Object { $_.Value })
    $excLines = @([regex]::Matches($logText, '(?m)^[^\r\n]*Exception[^\r\n]*') | ForEach-Object { $_.Value })
    # 离线环境噪音白名单：Mojang 会话/公钥服务不可达（与本机存档可恢复性无关）
    $noisePattern = 'api\.minecraftservices\.com|yggdrasil|authlib|Failed to request .*public key|Remote host terminated the handshake|SSLHandshakeException|EOFException'
    $real = New-Object System.Collections.Generic.List[string]
    foreach ($l in ($errLines + $excLines)) {
        if (-not $StrictErrors -and $l -match $noisePattern) { $script:ignored.Add($l.Trim()); continue }
        $real.Add($l.Trim())
    }
    $ok11 = ($real.Count -eq 0)
    $detail11 = "ERROR=$($errLines.Count) Exception=$($excLines.Count)"
    if ($script:ignored.Count -gt 0) { $detail11 += "（豁免离线网络噪音 $($script:ignored.Count) 条，见报告）" }
    if (-not $ok11) { $detail11 += "；首条：" + $real[0] }
    Add-Result 11 '启动日志 ERROR 数为 0' $ok11 $detail11

    # ── 断言 12：RCON stop → All chunks are saved ──────────────────
    $rconOk = $false
    $savedOk = $false
    $rconDetail = ''
    if ($script:javaProc.HasExited) {
        $rconDetail = 'java 已退出，无法做 RCON stop'
    } else {
        $r = Invoke-RconCommandWithRetry -Password $rconPass -Port $RconPort -Command 'stop'
        $rconOk = [bool]$r.ok
        if (-not $r.ok) { $rconDetail = "RCON 失败：$($r.error)" }
        if (-not $script:javaProc.WaitForExit(90000)) {
            $rconDetail += ' java 90s 内未退出'
            try { $script:javaProc.Kill(); $script:javaKilled = $true } catch { }
        }
        $logText2 = ''
        if (Test-Path -LiteralPath $latest) { $logText2 = Get-Content -LiteralPath $latest -Raw }
        $savedOk = [bool]($logText2 -match 'All chunks are saved|All dimensions are saved')
        if (-not $savedOk) { $rconDetail += ' 日志里没有 All chunks are saved' }
    }
    Add-Result 12 'RCON stop 后日志出现 All chunks are saved' ($rconOk -and $savedOk) $rconDetail

    # ── 断言 13：服务端配置真的还原了（不是"合成一份能启动的"）──────────
    $cfgEntry = @($entries | Where-Object { $_.kind -eq 'config' })[0]
    $wantCfgFiles = 0
    if ($cfgEntry -and $null -ne $cfgEntry.counts.fileCount) { $wantCfgFiles = [int64]$cfgEntry.counts.fileCount }
    $cfgOk = (Test-Path -LiteralPath $propsPath)
    $cfgDetail = "properties=$cfgOk 来源=$(if ($propsFromBackup) { '备份' } else { '合成/缺失' })"
    if ($cfgOk) {
        $propsText = Get-Content -LiteralPath $propsPath -Raw
        # 这几个键演练的合成基线里没有：它们在，就说明用的确实是备份那份配置
        $markers = @('white-list', 'enforce-whitelist', 'difficulty', 'spawn-monsters')
        $foundMarkers = @($markers | Where-Object { $propsText -match "(?m)^\s*$_\s*=" })
        $cfgOk = $propsFromBackup -and ($foundMarkers.Count -ge 2)
        $cfgDetail += "；备份特征键=$($foundMarkers -join '/')"
        # 口令必须是演练自己注入的，不能是备份里那份（可能为空、也可能是生产口令）
        $pwOk = [bool]($propsText -match "(?m)^\s*rcon\.password\s*=\s*$([regex]::Escape($rconPass))\s*$")
        $cfgOk = $cfgOk -and $pwOk
        $cfgDetail += "；演练口令已注入=$pwOk"
        if ($wantCfgFiles -gt 0) {
            $cfgDetail += "；清单登记 $wantCfgFiles 个配置文件"
        }
    }
    Add-Result 13 'server.properties 与配置文件来自备份（非合成）' $cfgOk $cfgDetail

    # ── 断言 14：插件配置与数据库真的还原了 ──────────────────────────
    $plugEntry = @($entries | Where-Object { $_.kind -eq 'plugins' })[0]
    $wantPlugFiles = 0
    if ($plugEntry -and $null -ne $plugEntry.counts.fileCount) { $wantPlugFiles = [int64]$plugEntry.counts.fileCount }
    $plugDir = Join-Path $serverDir 'plugins'
    $havePlugFiles = 0
    if (Test-Path -LiteralPath $plugDir) {
        $havePlugFiles = @(Get-ChildItem -LiteralPath $plugDir -Recurse -File -Force -ErrorAction SilentlyContinue).Count
    }
    # 允许少量差异（.paper-remapped 等运行期缓存），但主体必须在
    $plugOk = ($wantPlugFiles -gt 0 -and $havePlugFiles -ge [math]::Floor($wantPlugFiles * 0.9))
    $coreProtect = Test-Path -LiteralPath (Join-Path $plugDir 'CoreProtect/database.db')
    Add-Result 14 '插件目录与配置从备份还原（≥90% 条目）' $plugOk ("期望 $wantPlugFiles 个，实际 $havePlugFiles 个；CoreProtect 库=$coreProtect")

    # ── 断言 15：server-config.zip 的包内路径契约（R8 #3）──────────────
    #   这一条只回答一个问题：包里的条目带 Leaf 前缀，恢复时**剥了没有**、落位对不对？
    #   判据全是可执行事实（真解压的报告 + 落盘 SHA256），不是读源码文本：
    #     a) 允许"全剥（新包）"或"全不剥（旧包）"，不许同一个包里两种混杂
    #     b) 包里声明的 server/server.properties 必须落在 <drill>/server/server.properties
    #     c) 落盘内容与 zip 内条目**逐字节相同**（备份即真相，不是合成的基线）
    #     d) 不许出现 <drill>/server-config/（前缀没剥时的错位目录）
    #   回退到"直接 ExtractToDirectory 到 drillRoot"⇒ (b)(c)(d) 同时变红。
    $contractOk = $false
    $contractDetail = 'manifest 里没有 config 组件（未备份 server-config.zip）'
    if ($script:cfgFacts) {
        # 判据函数在 lib 里（唯一实现、测试直接覆盖）：见 Test-ServerConfigPackContract
        $cc = Test-ServerConfigPackContract -Facts $script:cfgFacts
        $contractOk = $cc.Ok
        $contractDetail = $cc.Detail
    }
    Add-Result 15 'server-config.zip 按包内契约剥离 Leaf 前缀并落位（内容=备份）' $contractOk $contractDetail

    $rep = Write-Report
    # ★ OPS-14：退出码由 verdict **单一决定**（不再只看 $rep.fail）。
    #   verdict=PASS 需要同时满足"0 失败"与"断言条数=期望"，任何一个不满足都必须 exit 1。
    $exitCode = 0
    if ($rep.verdict -ne 'PASS') { $exitCode = 1 }
} catch {
    Write-Host "演练中断：$($_.Exception.Message)" -ForegroundColor Red
    # 不是一条断言，而是"演练被中断"的显式记录：报告里必须能看出为什么没跑完
    Add-Result 99 '演练完整跑完（未被中断）' $false ("中断于：" + $_.Exception.Message)
    try { $rep = Write-Report } catch { }
    $exitCode = 1
} finally {
    Stop-DrillJava
}

# ── 收尾：清理大件，只留报告与证据日志 ────────────────────────────
if (-not $KeepArtefacts) {
    # 先把证据日志搬到演练根下，再删掉整个骨架（含还原出来的世界、bots、plugins）
    $logSrc = Join-Path $serverDir 'logs'
    $logDst = Join-Path $drillRoot 'logs'
    if (Test-Path -LiteralPath $logSrc) {
        New-Item -ItemType Directory -Force -Path $logDst | Out-Null
        Copy-Item (Join-Path $logSrc '*') -Destination $logDst -Recurse -Force -ErrorAction SilentlyContinue
    }
    $keepNames = @('report.json', 'report.md', 'logs')
    foreach ($item in @(Get-ChildItem $drillRoot -Force -ErrorAction SilentlyContinue)) {
        if ($keepNames -contains $item.Name) { continue }
        Remove-Item $item.FullName -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$passed = @($script:results | Where-Object { $_.status -eq 'PASS' }).Count
$failed = @($script:results | Where-Object { $_.status -eq 'FAIL' }).Count
$expectedN = [int]$script:expectedAssertions
$actualN = [int]$script:results.Count
$verdict = $(if ($failed -eq 0 -and $actualN -eq $expectedN) { 'PASS' } else { 'FAIL' })
Write-Host ''
Write-Host '────────────────────────────────────────────'
# ★ OPS-14：控制台结论与 report.json / 退出码同源（三处不许各说各话）
if ($verdict -eq 'PASS') {
    Write-Host ("恢复演练 PASS：{0}/{1} 条断言通过（期望 {2} 条 / 实际 {3} 条）" -f $passed, $actualN, $expectedN, $actualN) -ForegroundColor Green
} else {
    Write-Host ("恢复演练 FAIL：{0} 通过 / {1} 失败（期望 {2} 条 / 实际 {3} 条）" -f $passed, $failed, $expectedN, $actualN) -ForegroundColor Red
    if ($actualN -ne $expectedN) {
        Write-Host ("   ✗ 断言条数不符：期望 {0} 条、实际只落了 {1} 条 —— 有断言没跑（verdict 因此为 FAIL）" -f $expectedN, $actualN) -ForegroundColor Red
    }
    foreach ($r in @($script:results | Where-Object { $_.status -eq 'FAIL' })) {
        Write-Host "   ✗ #$($r.id) $($r.name) — $($r.detail)" -ForegroundColor Red
    }
}
if (Test-Path (Join-Path $drillRoot 'report.json')) {
    Write-Host "证据：$(Join-Path $drillRoot 'report.json')"
    Write-Host "      $(Join-Path $drillRoot 'report.md')"
}
if (-not $KeepArtefacts) { Write-Host '（骨架已清理；要保留现场请加 -KeepArtefacts）' -ForegroundColor DarkGray }
exit $exitCode

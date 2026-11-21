#Requires -Version 5.1
<#
.SYNOPSIS
    从零供给：把「干净 clone」变成「能跑的服务端」（R6 #7）。

.DESCRIPTION
    问题（R6 #7，CONFIRMED）：
      干净 clone 里没有跑起来所需的三件硬前置，而且**没有任何代码去读**现成的线索：
        · `.tools/`（JDK）             —— `.gitignore` 排除了（约 300 MB 二进制）
        · `data/server/server.jar`     —— `*.jar` 被排除
        · `data/server/server.properties` —— 只跟踪 `server.properties.example`
        · `data/server/world*` / `plugins/` —— 被排除（首次启动自动生成，不需要供给）
      于是照 README 走完 clone 之后，双击「启动面板.bat」必然停在
      `[错误] 找不到 JDK（.tools\jdk-*\bin\java.exe）` 或 `[错误] 找不到 server\server.jar`。

    ★ t3-clean-checkout（P1，2026-11-20）：供给线索本身也不在干净检出里。
      以前本脚本读 `data/server/.paper-url` 拿下载地址，而 `.gitignore` 只放行 data/server 下
      几个文本白名单（bukkit.yml / server.properties.example / …），**没有** `.paper-url`
      ⇒ 干净检出必然缺 ⇒ 在「读配置」这一步就 `exit 2`，连 `-JarFile <本地 jar>` 这条
      完全离线的路径都走不到（"本机恰好有这个文件"把缺陷整个掩盖了）。
      现在，版本 / 下载地址 / sha256 是**入库**的 `config/paper.json`
      （解析实现只有一份：`scripts/lib/paper_config.ps1`；`data/server/paper.json` 可本地覆盖，
      旧 `.paper-url` 仍兼容读取但会打「已废弃」警告）。

    本脚本就是那条「照做即可」的路径。四步都**幂等**，可以反复跑：

      1) JDK 21    优先用 `.tools/jdk*\bin\java.exe`；没有则
                   · `-JdkZip <zip>`   本地 zip 解压到 `.tools/`
                   · `-JdkUrl <url>`   下载 zip 再解压
                   · `-JavaHome <dir>` 把机器上已有的 JDK 21 做成 `.tools/jdk-system` 目录联接
                                       （junction，不复制 300 MB）
                   都没有就打印**具体候选路径**与**照抄即可的命令**（不猜、不瞎下）。

      2) Paper jar 读 `config/paper.json`（入库）⇒ 落到 `data/server/server.jar`，
                   并用配置里的 **sha256** 校验。
                   `-JarFile <jar>` 可完全离线：不下载、只校验 + 落地 ——
                   **配置读取阶段不会再因为缺旧文件而退出**（配置在也照样能走离线路径）。
                   已存在且指纹一致 ⇒ 直接跳过（**不会**拿新版覆盖你正在跑的那份）；
                   指纹不一致 ⇒ 拒绝，要覆盖必须显式 `-Force`。

      3) 服务端配置 缺失时从 `data/server/server.properties.example` 生成
                   `data/server/server.properties`，
                   并把模板里的 `rcon.password=CHANGE_ME` 换成随机 32 位十六进制口令
                   （`enable-rcon=true` 保留 —— `stop-panel` 的优雅关服链依赖 RCON）。
                   `data/server/eula.txt` 缺失时补 `eula=true`。
                   已存在则**只体检不修改**（可能正是在跑的那台服）。

      4) 网络绑定  ★ SEC-02（2026-11-15）：调用 `node mindcraft/tools/server-net.mjs apply`，
                   把 `config/network.json` 的 bind / whiteList / onlineMode **真正写进**
                   `server.properties`，再回读并打印最终监听地址。
                   为什么必须在这一步做：`server.properties` 被 `.gitignore` 排除，干净 clone
                   只有 `server.properties.example`，而模板里 `server-ip=` 是**空** ⇒ 空 = Paper
                   监听 `0.0.0.0`（25565 与 25575 都对局域网敞开）。只「复制模板 + 随机化口令」
                   不等于完成供给 —— 新机器走完 provision 仍会裸奔，SEC-02 在首次部署路径上等于没修。
                   缺 Node（≥22）时本步**明确失败**（不静默跳过）：没有它就无法收敛。

    安全与仓库卫生：
      · 口令只写进被 `.gitignore` 排除的 `data/server/server.properties`，**不打印全文、不入库**；
      · 下载的 `data/server/server.jar` 与解出的 `.tools/**` 同样被 `.gitignore` 排除 ⇒ 不会污染仓库；
      · 本脚本**不下载大文件进仓库**，只落到被忽略的本地路径。
      · 入库的只有「文本配置 + 版本线索」：`config/paper.json`（版本/地址/sha256）、
        `data/server/*.yml`、`server.properties.example`。

.PARAMETER DryRun
    只体检 + 打印计划：不下载、不解压、不建 junction、不写任何文件（零副作用）。

.PARAMETER Force
    允许覆盖已存在但指纹不符的 `data/server/server.jar`（默认拒绝）。

.PARAMETER JarFile
    离线模式：用本地已有的 paper jar，而不是走网络（不下载，只校验 + 同卷落地）。
    即使仓库里没有任何 Paper 配置也能走完 —— 只是不做指纹校验（会打 WARN）。

.PARAMETER JdkZip
    离线模式：本地 JDK 21 zip（Temurin / OpenJDK 均可），解压到 `.tools/`。

.PARAMETER JdkUrl
    在线模式：JDK zip 的下载地址（不传就不用网络，见 README「从零供给」）。

.PARAMETER JavaHome
    把机器上已有的 JDK 21 目录做成 `.tools/jdk-system` junction（不复制整包）。

.PARAMETER SkipJdk
    只供给 jar 与配置，JDK 由你自己准备（此时本脚本不校验 JDK）。

.EXAMPLE
    # 先体检（零副作用，最适合第一次跑）
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\provision.ps1 -DryRun

.EXAMPLE
    # 有网络：只差 jar 和配置时
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\provision.ps1

.EXAMPLE
    # 全离线：自带 JDK zip 与 paper jar
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\provision.ps1 `
        -JdkZip D:\downloads\OpenJDK21U-jdk_x64_windows_hotspot_21.0.5_11.zip `
        -JarFile D:\old-machine\server.jar

.EXAMPLE
    # 机器上已装 JDK 21，别复制 300 MB，做目录联接
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\provision.ps1 `
        -JavaHome 'C:\Program Files\Eclipse Adoptium\jdk-21.0.5.11-hotspot'

.NOTES
    退出码：
      0 = 四项前置全部就绪（`-DryRun` 下表示「照此执行即可就绪」）；
      1 = 还有未满足项（已打印可照做的下一步）；
      2 = 参数/环境错误（缺 `data/server/`、既没有 Paper 配置也没有 `-JarFile` 也没有现成 jar、
          给定的 zip/jar 路径不存在等）。
          ★ 缺旧 `data/server/.paper-url` **不再**是这一类错误：版本线索已经入库（`config/paper.json`）。
#>
[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$Force,
    [string]$JarFile = '',
    [string]$JdkZip = '',
    [string]$JdkUrl = '',
    [string]$JavaHome = '',
    [switch]$SkipJdk
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$root   = Split-Path -Parent $PSScriptRoot
$server = Join-Path $root 'data/server'
$tools  = Join-Path $root '.tools'

# ── 输出小工具（与 clone-all.ps1 / release.ps1 风格一致）──────────────
$script:StepNo = 0
function Write-Step([string]$m) {
    $script:StepNo++
    Write-Host ''
    Write-Host ('=' * 78) -ForegroundColor DarkGray
    Write-Host ('[{0}/3] {1}' -f $script:StepNo, $m) -ForegroundColor Cyan
}
function Write-Ok([string]$m)   { Write-Host "      OK   $m" -ForegroundColor Green }
function Write-Info([string]$m) { Write-Host "           $m" -ForegroundColor DarkGray }
function Write-Warn2([string]$m) { Write-Host "      WARN $m" -ForegroundColor Yellow }
function Write-Bad([string]$m)  { Write-Host "      FAIL $m" -ForegroundColor Red }
function Write-Plan([string]$m) { Write-Host "      [DRYRUN] $m" -ForegroundColor Magenta }

$script:needAction = $false

function Get-ToolsJava {
    if (-not (Test-Path -LiteralPath $tools)) { return $null }
    foreach ($d in @(Get-ChildItem -LiteralPath $tools -Directory -ErrorAction SilentlyContinue)) {
        if ($d.Name -notmatch '^jdk') { continue }
        $j = Join-Path $d.FullName 'bin\java.exe'
        if (Test-Path -LiteralPath $j) { return $j }
    }
    return $null
}

function Get-JavaMajor([string]$exe) {
    # 注意：本脚本是 $ErrorActionPreference='Stop'。java.exe 把 -version 打到 stderr，
    # `2>&1` 会把那条 stderr 变成 ErrorRecord 并**立即中止**（实测：major 恒为 0）。
    # 所以这里临时把 EAP 降回 Continue 取文本，不依赖 try/catch 兜底。
    if (-not $exe -or -not (Test-Path -LiteralPath $exe)) { return 0 }
    $prevEap = $ErrorActionPreference
    $out = ''
    try {
        $ErrorActionPreference = 'Continue'
        $out = (& $exe -version 2>&1 | Out-String)
    }
    catch { $out = '' }
    finally { $ErrorActionPreference = $prevEap }
    if ($out -match 'version "(\d+)(?:\.(\d+))?') {
        $maj = [int]$Matches[1]
        if ($maj -eq 1 -and $Matches[2]) { $maj = [int]$Matches[2] }
        return $maj
    }
    return 0
}

function Get-Sha256([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLower()
}

function Find-SystemJdks {
    $cands = New-Object System.Collections.Generic.List[string]
    if ($env:JAVA_HOME) { $cands.Add($env:JAVA_HOME) }
    $cmd = Get-Command java -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Path) {
        # <jdk>\bin\java.exe ⇒ <jdk>
        # $HOME is read-only in PowerShell; do not name it $home
        $jdkHome = Split-Path -Parent (Split-Path -Parent $cmd.Path)
        if ($jdkHome) { $cands.Add($jdkHome) }
    }
    $bases = @(
        (Join-Path $env:ProgramFiles 'Eclipse Adoptium'),
        (Join-Path $env:ProgramFiles 'Java'),
        (Join-Path $env:ProgramFiles 'Microsoft'),
        (Join-Path $env:LOCALAPPDATA 'Programs\Eclipse Adoptium')
    )
    if (${env:ProgramFiles(x86)}) { $bases += (Join-Path ${env:ProgramFiles(x86)} 'Java') }
    foreach ($base in $bases) {
        if (-not $base -or -not (Test-Path -LiteralPath $base)) { continue }
        foreach ($d in @(Get-ChildItem -LiteralPath $base -Directory -ErrorAction SilentlyContinue)) {
            if ($d.Name -match 'jdk') { $cands.Add($d.FullName) }
        }
    }
    return @($cands | Where-Object { $_ -and (Test-Path -LiteralPath (Join-Path $_ 'bin\java.exe')) } | Sort-Object -Unique)
}

function New-JavaHomeJunction([string]$Link, [string]$Target) {
    # junction 不复制内容；删除时只能用 Directory::Delete（Remove-Item -Recurse 会进到目标里）
    if (Test-Path -LiteralPath $Link) {
        $item = Get-Item -LiteralPath $Link -Force
        if (-not ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
            throw "已存在同名目录且不是 junction：$Link（请先手动处理，不替你删）"
        }
        [System.IO.Directory]::Delete($Link)
    }
    $prevEap = $ErrorActionPreference
    $out = ''
    try {
        $ErrorActionPreference = 'Continue'
        $out = & cmd.exe /c ('mklink /J "{0}" "{1}"' -f $Link, $Target) 2>&1
    }
    finally { $ErrorActionPreference = $prevEap }
    if ($LASTEXITCODE -ne 0) { throw "mklink /J 失败：$($out -join ' ')" }
}

function Expand-JdkZip([string]$ZipPath) {
    if (-not (Test-Path -LiteralPath $tools)) { New-Item -ItemType Directory -Force -Path $tools | Out-Null }
    Write-Info "解压 $ZipPath → $tools"
    Expand-Archive -LiteralPath $ZipPath -DestinationPath $tools -Force
}

# ════════════════════════════════════════════════════════════════════
Write-Host '============================================================' -ForegroundColor DarkCyan
Write-Host '    从零供给：JDK + Paper jar + server.properties' -ForegroundColor White
Write-Host '    （R6 #7；幂等，可反复跑；-DryRun 零副作用）' -ForegroundColor DarkGray
Write-Host '============================================================' -ForegroundColor DarkCyan

if (-not (Test-Path -LiteralPath $server)) {
    Write-Bad "找不到 server 目录：$server"
    Write-Info '这里应该是仓库根目录下的 scripts/ 旁边。确认 clone 下来的是父仓（而不是只有 mindcraft/）。'
    exit 2
}
if ($DryRun) { Write-Info '模式：DRYRUN（只体检 + 打印计划，不写任何文件）' } else { Write-Info "仓库根：$root" }

# ════════════════════════════════════════════════════════════════════
# 1) JDK 21
# ════════════════════════════════════════════════════════════════════
Write-Step 'JDK 21（.tools\jdk*\bin\java.exe）'

$jdkOk = $false
$java = Get-ToolsJava

if ($java) {
    $maj = Get-JavaMajor $java
    if ($maj -ge 21) {
        Write-Ok "已就绪：$java（Java $maj）"
        $jdkOk = $true
    }
    else {
        Write-Bad "找到 JDK 但版本太低：$java（Java $maj；Paper 1.21 需要 Java ≥ 21）"
        Write-Info '删掉那个 .tools\jdk-* 目录后重跑本脚本（会重新解压/联接正确的 JDK 21）。'
        $script:needAction = $true
    }
}
elseif ($SkipJdk) {
    Write-Warn2 '按 -SkipJdk 跳过：本脚本不校验 JDK（start-panel 仍要求 .tools\jdk*\bin\java.exe）'
}
elseif ($JdkZip) {
    if (-not (Test-Path -LiteralPath $JdkZip)) {
        Write-Bad "给的 -JdkZip 不存在：$JdkZip"
        exit 2
    }
    if ($DryRun) {
        Write-Plan "解压 $JdkZip → $tools（得到一个 .tools\jdk-* 目录）"
        $jdkOk = $true
    }
    else {
        try {
            Expand-JdkZip $JdkZip
            $java = Get-ToolsJava
            $maj = Get-JavaMajor $java
            if ($java -and $maj -ge 21) { Write-Ok "已解压并就绪：$java（Java $maj）"; $jdkOk = $true }
            else {
                Write-Bad '解压完成但仍找不到 .tools\jdk*\bin\java.exe（zip 里可能不是 JDK，或结构不是单层 jdk-* 目录）'
                $script:needAction = $true
            }
        }
        catch {
            Write-Bad "解压失败：$($_.Exception.Message)"
            $script:needAction = $true
        }
    }
}
elseif ($JdkUrl) {
    if ($DryRun) {
        Write-Plan "下载 $JdkUrl"
        Write-Plan "解压到 $tools（得到一个 .tools\jdk-* 目录）"
        $jdkOk = $true
    }
    else {
        $tmp = Join-Path $env:TEMP ('provision-jdk-' + [guid]::NewGuid().ToString('n').Substring(0, 8) + '.zip')
        try {
            Write-Info "下载 $JdkUrl"
            Invoke-WebRequest -Uri $JdkUrl -OutFile $tmp -UseBasicParsing
            Expand-JdkZip $tmp
            $java = Get-ToolsJava
            $maj = Get-JavaMajor $java
            if ($java -and $maj -ge 21) { Write-Ok "已解压并就绪：$java（Java $maj）"; $jdkOk = $true }
            else { Write-Bad '解压完成但仍找不到 .tools\jdk*\bin\java.exe'; $script:needAction = $true }
        }
        catch {
            Write-Bad "下载/解压失败：$($_.Exception.Message)"
            Write-Info '离线环境请改用 -JdkZip（把 JDK 21 的 Windows x64 .zip 拷过来）。'
            $script:needAction = $true
        }
        finally {
            if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
        }
    }
}
elseif ($JavaHome) {
    if (-not (Test-Path -LiteralPath (Join-Path $JavaHome 'bin\java.exe'))) {
        Write-Bad "给的 -JavaHome 不是 JDK 目录（缺 bin\java.exe）：$JavaHome"
        exit 2
    }
    $maj = Get-JavaMajor (Join-Path $JavaHome 'bin\java.exe')
    if ($maj -lt 21) {
        Write-Bad "-JavaHome 指向的 JDK 版本太低：Java $maj（需要 ≥ 21）"
        exit 2
    }
    $link = Join-Path $tools 'jdk-system'
    if ($DryRun) {
        Write-Plan "建目录联接：$link → $JavaHome（不复制文件）"
        $jdkOk = $true
    }
    else {
        try {
            if (-not (Test-Path -LiteralPath $tools)) { New-Item -ItemType Directory -Force -Path $tools | Out-Null }
            New-JavaHomeJunction $link $JavaHome
            $java = Get-ToolsJava
            if ($java) { Write-Ok "已建立 .tools\jdk-system → $JavaHome（Java $maj）"; $jdkOk = $true }
            else { Write-Bad "junction 建好但 .tools\jdk*\bin\java.exe 仍不可见：$link"; $script:needAction = $true }
        }
        catch {
            Write-Bad "建立目录联接失败：$($_.Exception.Message)"
            Write-Info '可直接用 -JdkZip 解压一份 JDK 21，或手动把 JDK 解开到 .tools\jdk-21*。'
            $script:needAction = $true
        }
    }
}
else {
    $cands = @(Find-SystemJdks)
    Write-Warn2 '没有 .tools\jdk*（.gitignore 排除了它，干净 clone 里必然没有）'
    if ($cands.Count -gt 0) {
        Write-Info '本机已有 JDK，挑一个版本 ≥ 21 的做成目录联接即可 —— 照抄其中一条：'
        foreach ($c in $cands) {
            $maj = Get-JavaMajor (Join-Path $c 'bin\java.exe')
            $tag = if ($maj -ge 21) { "Java $maj" } else { "Java $maj（太低，需要 21）" }
            Write-Info ('  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\provision.ps1 -JavaHome "{0}"   # {1}' -f $c, $tag)
        }
    }
    else {
        Write-Info '本机也没有 JDK 21。两条路任选其一（都需要你提供一次文件/下载）：'
        Write-Info '  A) 下载 JDK 21（Windows x64 的 .zip，Temurin/OpenJDK 都行）：https://adoptium.net/temurin/releases/?version=21'
        Write-Info '     然后：powershell -NoProfile -ExecutionPolicy Bypass -File scripts\provision.ps1 -JdkZip <下载到的.zip>'
        Write-Info '  B) 已有 JDK 21 在别处：加 -JavaHome "<那个目录>"'
    }
    $script:needAction = $true
}

# ════════════════════════════════════════════════════════════════════
# 2) Paper jar（读入库的 config/paper.json）
#
# ★ t3-clean-checkout（P1，2026-11-20）：这里以前读 data/server/.paper-url。
#   那个文件**不在** .gitignore 的 data/server 白名单里 ⇒ 干净检出必然没有 ⇒ 在
#   「读配置」阶段就 exit 2 —— `-JarFile` 这条完全离线的路径根本走不到。
#   现在：版本/地址/sha256 由 scripts/lib/paper_config.ps1 统一解析
#   （data/server/paper.json 本地覆盖 > config/paper.json 入库真源 > 旧 .paper-url 兼容）。
# ════════════════════════════════════════════════════════════════════
Write-Step 'Paper 服务端 jar（data\server\server.jar）'

$paperLib = Join-Path $PSScriptRoot 'lib/paper_config.ps1'
if (-not (Test-Path -LiteralPath $paperLib)) {
    Write-Bad "缺少 $paperLib —— 供给脚本不完整（这个文件是入库的）"
    exit 2
}
. $paperLib
$paperCfg = Get-PaperConfig -Root $root -ServerDir $server

$paperUrl  = [string]$paperCfg.Url
$expectSha = [string]$paperCfg.Sha256
$jarLeaf   = [string]$paperCfg.FileName
if (-not $jarLeaf) { $jarLeaf = 'paper.jar' }

foreach ($w in @($paperCfg.Warnings)) { Write-Warn2 $w }

if ($paperCfg.Ok) {
    Write-Ok ("Paper 配置：{0}（版本 {1}）" -f $paperCfg.Source, $paperCfg.Version)
    Write-Info ("  文件 {0}" -f $paperCfg.FileName)
    if ($expectSha) { Write-Info ("  期望 sha256 {0}…" -f $expectSha.Substring(0, 16)) }
    else { Write-Warn2 '  配置里没有 sha256 ⇒ 供给（下载/拷入）时不做指纹校验' }
}
else {
    Write-Warn2 $paperCfg.Reason
    Write-Info '  （入库的 config/paper.json 应该在这里；仓库不完整时才缺它）'
}

$jarTarget = Join-Path $server 'server.jar'
$jarOk = $false
$needDownload = $true

# 只有「什么线索都没有」才算环境错误：没有配置、没有 -JarFile、也没有现成的 jar。
# 有 -JarFile 就必须能走完（离线路径）；有现成 jar 就按最大努力校验后放行。
if (-not $paperCfg.Ok -and -not $JarFile -and -not (Test-Path -LiteralPath $jarTarget)) {
    Write-Bad '既没有 Paper 配置，也没有 -JarFile，也没有现成的 data\server\server.jar ⇒ 不知道要供给哪个版本'
    Write-Info '  修法 A：恢复入库的 config/paper.json（它本该跟着仓库来）'
    Write-Info '  修法 B：离线机器用 -JarFile <本地 paper.jar>（不下载，只校验 + 落地）'
    exit 2
}

if (Test-Path -LiteralPath $jarTarget) {
    $have = Get-Sha256 $jarTarget
    if (-not $expectSha) {
        Write-Warn2 "data\server\server.jar 已存在；没有可用的 sha256 ⇒ 无法校验指纹，按已就绪处理"
        Write-Info "  sha256=$have"
        $jarOk = $true
        $needDownload = $false
    }
    elseif ($have -eq $expectSha) {
        Write-Ok "已就绪：data\server\server.jar（sha256 与 Paper 配置一致：$($expectSha.Substring(0, 16))…）"
        $jarOk = $true
        $needDownload = $false
    }
    elseif ($Force) {
        Write-Warn2 "data\server\server.jar 指纹不符（期望 $expectSha，实际 $have）—— 按 -Force 重新供给"
    }
    else {
        Write-Bad "data\server\server.jar 已存在但指纹不符（期望 $expectSha，实际 $have）"
        Write-Info '这可能正是你**在跑**的另一个版本；确认要覆盖再加 -Force。'
        $script:needAction = $true
        $needDownload = $false
    }
}

if ($needDownload) {
    # ★ OPS-11（2026-11-15）：落盘必须**原子**。
    #   以前：下载到 %TEMP%（通常在 C:）→ Move-Item 到仓库盘（本例 E:）—— 跨卷 Move **不是**
    #   重命名，而是"复制 + 删源"；复制到一半（Ctrl-C/断电/磁盘满/AV 扫描）就得到**半截 jar**，
    #   而原来的好 jar 已被 -Force 覆盖，且没有任何标记能被后续检查发现（下次起服 java 报
    #   "Invalid or corrupt jarfile"）。本地拷贝那条 -Force 直接覆盖目标，同理。
    #   现在：一律先落到**目标同目录**的暂存文件（同一卷）→ 复验 sha256 → 同卷 rename 覆盖。
    #   rename 在同一卷上是原子的：server.jar 要么是旧的完整文件，要么是新的完整文件。
    #   暂存名以 .jar 结尾 ⇒ 命中 .gitignore 的 `*.jar`，所以干净 clone 的 git status 不会多出未跟踪文件。
    $jarStaging = Join-Path $server '.provision-staging.jar'
    if ($JarFile) {
        if (-not (Test-Path -LiteralPath $JarFile)) {
            Write-Bad "给的 -JarFile 不存在：$JarFile"
            exit 2
        }
        $have = Get-Sha256 $JarFile
        if ($expectSha -and $have -ne $expectSha) {
            Write-Bad "-JarFile 的 sha256 与 Paper 配置（config/paper.json）不一致（期望 $expectSha，实际 $have）"
            Write-Info '要么换一份正确的 jar，要么确认 config/paper.json 与实际要跑的版本一致。'
            $script:needAction = $true
        }
        elseif (-not $expectSha) {
            # 没有比对基准时必须**说出来**：不校验 ≠ 校验通过（否则离线路径会静默降级成"看起来验过了"）
            Write-Warn2 "没有可用的 sha256 可比对 ⇒ 本次拷入**不做**指纹校验（实际 sha256=$have）"
            if ($DryRun) {
                Write-Plan "复制 $JarFile → $jarStaging（同卷暂存；不校验指纹）"
                Write-Plan "同卷 rename 到 $jarTarget"
                $jarOk = $true
            }
            else {
                try {
                    if (Test-Path -LiteralPath $jarStaging) { Remove-Item -LiteralPath $jarStaging -Force -ErrorAction Stop }
                    Copy-Item -LiteralPath $JarFile -Destination $jarStaging -Force -ErrorAction Stop
                    Move-Item -LiteralPath $jarStaging -Destination $jarTarget -Force -ErrorAction Stop
                    Write-Ok "已从本地拷入：$jarTarget（暂存 → 同卷 rename；**未校验指纹**）"
                    $jarOk = $true
                }
                catch {
                    Write-Bad "本地拷贝失败：$($_.Exception.Message)"
                    $script:needAction = $true
                }
                finally {
                    if (Test-Path -LiteralPath $jarStaging) { Remove-Item -LiteralPath $jarStaging -Force -ErrorAction SilentlyContinue }
                }
            }
        }
        elseif ($DryRun) {
            Write-Plan "复制 $JarFile → $jarStaging（同卷暂存）"
            Write-Plan "复验 sha256 → 同卷 rename 到 $jarTarget"
            $jarOk = $true
        }
        else {
            try {
                if (Test-Path -LiteralPath $jarStaging) { Remove-Item -LiteralPath $jarStaging -Force -ErrorAction Stop }
                Copy-Item -LiteralPath $JarFile -Destination $jarStaging -Force -ErrorAction Stop
                $stagedSha = Get-Sha256 $jarStaging
                if ($expectSha -and $stagedSha -ne $expectSha) {
                    throw ("暂存文件 sha256 不符（期望 $expectSha，实际 $stagedSha）—— 复制过程被中断/篡改，拒绝落盘")
                }
                # 同卷 rename：原子替换（-Force 覆盖旧 jar）
                Move-Item -LiteralPath $jarStaging -Destination $jarTarget -Force -ErrorAction Stop
                Write-Ok "已从本地拷入：$jarTarget（暂存 → 复验 sha256 → 同卷 rename）"
                $jarOk = $true
            }
            catch {
                Write-Bad "本地拷贝失败：$($_.Exception.Message)"
                $script:needAction = $true
            }
            finally {
                if (Test-Path -LiteralPath $jarStaging) { Remove-Item -LiteralPath $jarStaging -Force -ErrorAction SilentlyContinue }
            }
        }
    }
    else {
        if ($DryRun) {
            Write-Plan "下载 $paperUrl"
            Write-Plan "校验 sha256（期望 $expectSha）"
            Write-Plan "落到 $jarStaging（同卷暂存）→ 复验 → 同卷 rename 到 $jarTarget"
            $jarOk = $true
        }
        else {
            try {
                Write-Info "下载 $paperUrl"
                if (Test-Path -LiteralPath $jarStaging) { Remove-Item -LiteralPath $jarStaging -Force -ErrorAction Stop }
                # 直接下到目标同目录：跨卷复制这一步被彻底去掉
                Invoke-WebRequest -Uri $paperUrl -OutFile $jarStaging -UseBasicParsing -ErrorAction Stop
                $stagedSha = Get-Sha256 $jarStaging
                if ($expectSha -and $stagedSha -ne $expectSha) {
                    throw ("下载到的文件 sha256 不符（期望 $expectSha，实际 $stagedSha）—— 拒绝落盘，可能是镜像/代理改了内容")
                }
                Move-Item -LiteralPath $jarStaging -Destination $jarTarget -Force -ErrorAction Stop
                if ($expectSha) { Write-Ok "已就绪：$jarTarget（来自 $jarLeaf，暂存复验 sha256 + 同卷 rename）" }
                else { Write-Ok "已就绪：$jarTarget（来自 $jarLeaf，未校验 sha256）" }
                $jarOk = $true
            }
            catch {
                Write-Bad "下载失败：$($_.Exception.Message)"
                Write-Info '离线/被墙时用 -JarFile <本地 jar>（sha256 必须与 config/paper.json 一致）。'
                $script:needAction = $true
            }
            finally {
                if (Test-Path -LiteralPath $jarStaging) { Remove-Item -LiteralPath $jarStaging -Force -ErrorAction SilentlyContinue }
            }
        }
    }
}

# ════════════════════════════════════════════════════════════════════
# 3) server.properties / eula.txt
# ════════════════════════════════════════════════════════════════════
Write-Step '服务端配置（data\server\server.properties + eula.txt）'

$propsPath   = Join-Path $server 'server.properties'
$examplePath = Join-Path $server 'server.properties.example'
$eulaPath    = Join-Path $server 'eula.txt'
$cfgOk = $false

function Read-Props([string]$Path) {
    $kv = @{}
    foreach ($line in @(Get-Content -LiteralPath $Path -ErrorAction Stop)) {
        if ($line -match '^\s*#' -or $line -notmatch '=') { continue }
        $i = $line.IndexOf('=')
        $kv[$line.Substring(0, $i).Trim()] = $line.Substring($i + 1).Trim()
    }
    return $kv
}

if (Test-Path -LiteralPath $propsPath) {
    $kv = Read-Props $propsPath
    $rconOn = ($kv['enable-rcon'] -eq 'true')
    $rconPw = [string]$kv['rcon.password']
    if (-not $rconOn) {
        Write-Warn2 'server.properties 已存在，但 enable-rcon 不是 true ⇒ 优雅关服（stop-panel）会失败'
        Write-Info '  修法：把 enable-rcon 改成 true，并给 rcon.password 设一个强口令；或删掉该文件后重跑本脚本'
        $script:needAction = $true
    }
    elseif (-not $rconPw -or $rconPw -eq 'CHANGE_ME') {
        Write-Warn2 'server.properties 已存在，但 rcon.password 还是空的/CHANGE_ME ⇒ RCON 认证会失败'
        Write-Info '  修法：设一个强口令（例如 openssl rand -hex 16 的结果）。本脚本不替你改**已存在**的文件（可能是在跑的服）。'
        $script:needAction = $true
    }
    else {
        Write-Ok '已就绪：data\server\server.properties（enable-rcon=true 且口令已设置）'
        Write-Info '  （口令内容不打印）'
        $cfgOk = $true
    }
}
elseif (-not (Test-Path -LiteralPath $examplePath)) {
    Write-Bad "既没有 data\server\server.properties，也没有 data\server\server.properties.example —— 无法生成配置"
    exit 2
}
else {
    # 生成一份：模板全保留，只把 CHANGE_ME 口令换成随机 32 位十六进制
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $bytes = New-Object byte[] 16
        $rng.GetBytes($bytes)
        $newPw = -join ($bytes | ForEach-Object { $_.ToString('x2') })
    }
    finally { $rng.Dispose() }

    $outLines = New-Object System.Collections.Generic.List[string]
    foreach ($line in @(Get-Content -LiteralPath $examplePath -ErrorAction Stop)) {
        if ($line -match '^\s*rcon\.password\s*=') {
            $outLines.Add("rcon.password=$newPw")
        }
        else {
            $outLines.Add($line)
        }
    }
    if (-not ($outLines | Where-Object { $_ -match '^\s*rcon\.password\s*=' })) {
        $outLines.Add("rcon.password=$newPw")
    }

    if ($DryRun) {
        Write-Plan "从 server.properties.example 生成 $propsPath（模板 $($outLines.Count) 行）"
        Write-Plan 'rcon.password：随机 32 位十六进制（不打印；enable-rcon=true 保留）'
        $cfgOk = $true
    }
    else {
        [System.IO.File]::WriteAllLines($propsPath, $outLines, (New-Object System.Text.UTF8Encoding($false)))
        Write-Ok "已生成：$propsPath（来自 server.properties.example，rcon.password 已换成随机 32 位十六进制）"
        Write-Info '口令只写在被 .gitignore 排除的文件里；要查看：Select-String "rcon.password" data\server\server.properties'
        $cfgOk = $true
    }
}

# eula.txt：Paper 要求 eula=true，否则首次启动直接退出
if (Test-Path -LiteralPath $eulaPath) {
    $eulaLine = @(Get-Content -LiteralPath $eulaPath -ErrorAction SilentlyContinue | Where-Object { $_ -match '^\s*eula\s*=' })
    if ($eulaLine -and (($eulaLine -join '') -match '=\s*true')) {
        Write-Ok '已就绪：data\server\eula.txt（eula=true）'
    }
    else {
        Write-Warn2 'data\server\eula.txt 存在但不是 eula=true —— 服务端会拒绝启动'
        Write-Info '  修法：把该文件改成 eula=true（同意 Minecraft EULA：https://aka.ms/MinecraftEULA）'
        $script:needAction = $true
    }
}
elseif ($DryRun) {
    Write-Plan "写 $eulaPath（eula=true）"
}
else {
    [System.IO.File]::WriteAllText($eulaPath, "eula=true`r`n", (New-Object System.Text.UTF8Encoding($false)))
    Write-Ok "已补写：$eulaPath（eula=true）"
}

# ════════════════════════════════════════════════════════════════════
# 3.5) SEC-02 首次部署收敛：config/network.json → server.properties
#
# 为什么需要这一步（SEC-02 的「首次部署路径」漏洞）：
#   `config/network.json` 的头注释写着它是 server.properties 里那四行
#   （server-ip / white-list / enforce-whitelist / online-mode）的**唯一真源**，
#   但「真源」只有在**有人调用 apply** 时才会流到目标文件。以前 provision 全程不调用它：
#   · server.properties 被 .gitignore 排除 ⇒ 本机上改好的 server-ip 不会进仓库；
#   · 干净 clone 带的是 server.properties.example，其中 `server-ip=` 是**空**；
#   · 空 = Paper 监听 0.0.0.0 ⇒ 25565（游戏）与 25575（RCON，跟 server-ip 走）都对局域网敞开。
#   于是「本机安全、新机器不安全」，SEC-02 修了个寂寞。本步把 apply 接进部署路径，并回读打印。
# ════════════════════════════════════════════════════════════════════
function Invoke-Sec02BindConvergence {
    <#
      返回 @{ Ok; ServerIp; BindAll; Reason; ApplyCode; NodePath; ApplyOutput; ShowOutput }
      判据来源（刻意**不**做第二套规则）：
        · 「该是什么值」= config/network.json，由 server-net.mjs 自己解释；
        · 「到底收敛没有」= server-net.mjs show 自己的结论（出现「需运行 apply」= 没收敛）；
        · 「是否绑所有网卡」= scripts/lib/rcon_exposure.ps1 的 Read-RconBinding（与启动门禁同一份）。
      这样 provision 打的字和启动门禁看到的状态不会各说各话。
    #>
    param(
        [Parameter(Mandatory = $true)][string]$Root,
        [switch]$DryRun,
        # 允许注入已解析好的 node（测试用）；为 $null 时按 scripts/lib/node_toolchain.ps1 解析
        [object]$NodeState
    )

    $res = [pscustomobject]@{
        Ok          = $false
        ServerIp    = ''
        BindAll     = $null
        Reason      = ''
        ApplyCode   = $null
        NodePath    = ''
        ApplyOutput = ''
        ShowOutput  = ''
    }

    # ★ t3-clean-checkout（P1）：这里原本写死 'server/server.properties'（旧布局）⇒ 干净检出
    #   跑完 jar/配置两步后，SEC-02 一定报「找不到 …\server\server.properties」，于是 provision
    #   永远 exit 1。路径改走 data/ 新布局（真源：scripts/lib/repo_paths.ps1 的 server）。
    $propsPath = Join-Path $Root 'data/server/server.properties'
    $serverNet = Join-Path $Root 'mindcraft/tools/server-net.mjs'

    # ★ t3-clean-checkout（2026-11-20）：-DryRun 下 server.properties **还没生成**（本脚本刚要生成它），
    #   此时报「找不到 server.properties」是**假失败** —— 干净检出上 DryRun 永远红，真跑却一路 OK。
    #   DryRun 的语义是"照此执行会怎样"，所以这里先跳过存在性判据；等 node / server-net.mjs
    #   两项判据过了，再由下面的 $DryRun 分支按"计划中"返回。
    if (-not (Test-Path -LiteralPath $propsPath) -and -not $DryRun) {
        $res.Reason = "找不到 $propsPath（server.properties 没生成成功）—— 无法收敛网络绑定"
        return $res
    }
    if (-not (Test-Path -LiteralPath $serverNet)) {
        $res.Reason = "找不到 $serverNet —— 没有它就没人把 config/network.json 写进 server.properties"
        return $res
    }

    # Node 判据只有一份（scripts/lib/node_toolchain.ps1，与启动/停止端同一个）
    if ($null -eq $NodeState) {
        $nodeLib = Join-Path $Root 'scripts/lib/node_toolchain.ps1'
        if (Test-Path -LiteralPath $nodeLib) {
            . $nodeLib
            $NodeState = Resolve-NodeExe -Root $Root -Override $env:MC_NODE_EXE -MinMajor 22
        }
    }
    if ($null -eq $NodeState) {
        $res.Reason = '缺 Node（≥22）且找不到 scripts/lib/node_toolchain.ps1 ⇒ 无法执行 server-net.mjs apply（server-ip 会停在空值 = 监听 0.0.0.0）'
        return $res
    }
    if (-not $NodeState.Ok) {
        $res.Reason = ("缺 Node（≥22）：无法执行 server-net.mjs apply ⇒ server-ip 会停在模板里的空值（= 监听 0.0.0.0）。原因：" + [string]$NodeState.Reason)
        return $res
    }
    $res.NodePath = [string]$NodeState.Path

    if ($DryRun) {
        $res.Ok = $true
        $res.Reason = 'dryrun'
        return $res
    }

    # node 的 stderr 不算失败，成败一律看退出码（与 release.ps1 同口径）
    $nodeExe = [string]$res.NodePath
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    Push-Location $Root
    try {
        $res.ApplyOutput = ((@(& $nodeExe $serverNet 'apply' 2>&1) | ForEach-Object { "$_" }) -join "`n")
        $res.ApplyCode = $LASTEXITCODE
        $res.ShowOutput = ((@(& $nodeExe $serverNet 'show' 2>&1) | ForEach-Object { "$_" }) -join "`n")
        $showCode = $LASTEXITCODE
    }
    catch {
        $res.Reason = ("执行 server-net.mjs 失败：" + $_.Exception.Message)
        return $res
    }
    finally {
        Pop-Location
        $ErrorActionPreference = $prevEap
    }

    if ($res.ApplyCode -ne 0) {
        $res.Reason = ("server-net.mjs apply 退出码 $($res.ApplyCode)（输出见下）")
        return $res
    }
    if ($showCode -ne 0) {
        $res.Reason = ("server-net.mjs show 退出码 $showCode —— 无法回读，不能声称已收敛")
        return $res
    }
    # 回读：用工具自己的结论（不做第二套「该不该一致」的判据）
    if ($res.ShowOutput -match '需运行 apply') {
        $res.Reason = 'apply 之后 server-net show 仍显示「需运行 apply」—— 没有收敛'
        return $res
    }

    # 从 show 的「实际:」行取 main 的 server-ip（只做展示，不做判断）
    $parts = ($res.ShowOutput -split '\[main\]')
    if ($parts.Count -ge 2) {
        $m = [regex]::Match($parts[1], '实际:\s*server-ip=(\S+)')
        if ($m.Success) { $res.ServerIp = $m.Groups[1].Value }
    }

    # 「是否绑所有网卡」用单一判据库（与 start-panel 的 RCON 门禁同一份）
    $exposureLib = Join-Path $Root 'scripts/lib/rcon_exposure.ps1'
    if (Test-Path -LiteralPath $exposureLib) {
        . $exposureLib
        $b = Read-RconBinding -PropertiesPath $propsPath
        $res.BindAll = [bool]$b.BindAll
    }
    else {
        # 兜底（判据库缺失时不影响主流程）：show 里空值会写成 (空=所有网卡)
        $res.BindAll = ($res.ServerIp -eq '' -or $res.ServerIp -like '*(空*')
    }

    if ($res.BindAll) {
        $res.Reason = 'server-ip 仍为空 ⇒ Paper 监听 0.0.0.0（25565/25575 局域网可达）'
        return $res
    }
    $res.Ok = $true
    $res.Reason = 'converged'
    return $res
}

Write-Step '网络绑定（SEC-02：让 config/network.json 真正生效）'
Write-Info '唯一真源 = config/network.json；本步执行 node mindcraft\tools\server-net.mjs apply（幂等，写前先 .bak 备份）'

$bind = Invoke-Sec02BindConvergence -Root $root -DryRun:$DryRun
$bindOk = $false
$bindLabel = '未收敛'
if ($DryRun) {
    # ★ 连 -DryRun 也要看结论：函数在真执行前就做完了「props 在不在 / server-net.mjs 在不在 /
    #   Node 有没有」这三项判据，所以这里能提前知道"真跑也收敛不了"，不该假装计划可用。
    if ($bind.Ok) {
        Write-Plan '运行 node mindcraft\tools\server-net.mjs apply（按 config/network.json 写 server-ip / white-list / enforce-whitelist / online-mode）'
        Write-Plan '回读 server-ip 并打印最终监听地址（bind=localhost ⇒ server-ip=127.0.0.1 ⇒ LAN 不可达）'
        $bindOk = $true
        $bindLabel = 'localhost（计划中）'
    }
    else {
        Write-Bad ("SEC-02 计划阶段就不可行：{0}" -f $bind.Reason)
        Write-Info '（-DryRun 不执行 apply；上面这条说明"真跑也收敛不了"，修好再跑）'
        $bindOk = $false
        $script:needAction = $true
    }
}
elseif ($bind.Ok) {
    $bindOk = $true
    $ip = $(if ($bind.ServerIp) { $bind.ServerIp } else { '127.0.0.1' })
    if ($bind.ServerIp -like '*(空*') { $ip = '127.0.0.1' }
    $bindLabel = $ip
    Write-Ok ("server-net.mjs apply 完成（server-ip={0}）" -f $ip)
    Write-Info '  white-list / enforce-whitelist / online-mode 也一并对齐了 config/network.json'
}
else {
    Write-Bad ("SEC-02 未收敛：{0}" -f $bind.Reason)
    if ($bind.ApplyOutput) {
        $head = (@($bind.ApplyOutput -split "`n") | Select-Object -First 8) -join ' | '
        Write-Info ("server-net apply 输出（前 8 行）：" + $head)
    }
    if ($bind.ShowOutput -and ($bind.ShowOutput -match '需运行 apply')) {
        $diffs = (@($bind.ShowOutput -split "`n") | Where-Object { $_ -match '需运行 apply' }) -join ' | '
        Write-Info ("仍不一致：" + $diffs)
    }
    Write-Info '修法：装 Node 22+ 后重跑本脚本；或手动 node mindcraft\tools\server-net.mjs apply 后重启服务器'
    $script:needAction = $true
}

# ★ SEC-02：把结论打成**一行**，让首次部署的人一眼看到，而不是靠推断
if ($bindOk) {
    Write-Host ("      OK   SEC-02 收敛状态：bind={0} / LAN 不可达（预期）" -f $bindLabel) -ForegroundColor Green
}
else {
    Write-Host '      WARN SEC-02 未收敛：server-ip 可能仍为空 ⇒ Paper 监听 0.0.0.0，同网段可连 25565/25575' -ForegroundColor Yellow
}

# ════════════════════════════════════════════════════════════════════
# 结果
# ════════════════════════════════════════════════════════════════════
Write-Host ''
Write-Host ('=' * 78) -ForegroundColor DarkGray
Write-Host '[结果] 四项前置' -ForegroundColor Cyan

$rows = @(
    [pscustomobject]@{ name = 'JDK 21'; ok = $jdkOk; where = '.tools\jdk*\bin\java.exe' },
    [pscustomobject]@{ name = 'Paper jar'; ok = $jarOk; where = 'data\server\server.jar' },
    [pscustomobject]@{ name = '服务端配置'; ok = $cfgOk; where = 'data\server\server.properties + eula.txt' },
    [pscustomobject]@{ name = '网络绑定'; ok = $bindOk; where = ("server-ip=$bindLabel（SEC-02 / config/network.json）") }
)
foreach ($r in $rows) {
    if ($r.ok) { Write-Host ('      OK   {0,-10} {1}' -f $r.name, $r.where) -ForegroundColor Green }
    else { Write-Host ('      FAIL {0,-10} {1}' -f $r.name, $r.where) -ForegroundColor Red }
}

$allOk = ($jdkOk -and $jarOk -and $cfgOk -and $bindOk)
Write-Host ''
# ★ SEC-02：无论最后成败，部署者都要能在最后一眼看到"网络绑定到底收敛没有"
if ($bindOk) {
    Write-Host ("      SEC-02 收敛状态：bind={0} / LAN 不可达（预期）" -f $bindLabel) -ForegroundColor Green
}
else {
    Write-Host '      SEC-02 收敛状态：**未收敛** —— server-ip 为空 ⇒ Paper 监听 0.0.0.0（25565/25575 局域网可达）' -ForegroundColor Red
    Write-Host '        修法：装 Node 22+ 后重跑本脚本，或手动 node mindcraft\tools\server-net.mjs apply 再重启服务器' -ForegroundColor Yellow
}
Write-Host ''
if ($allOk) {
    if ($DryRun) {
        Write-Host '      DRYRUN：按上面的计划执行即可就绪（本次没有写任何文件）。' -ForegroundColor Magenta
        Write-Host '      去掉 -DryRun 重跑一次来真正落地：powershell -NoProfile -ExecutionPolicy Bypass -File scripts\provision.ps1' -ForegroundColor Gray
    }
    else {
        Write-Host '      三项前置全部就绪 —— 现在可以启动：' -ForegroundColor Green
        Write-Host '        双击 启动面板.bat' -ForegroundColor Gray
        Write-Host '        （或 powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start-panel.ps1）' -ForegroundColor Gray
        Write-Host '      首次启动较慢（Paper 要在 data\server\ 里生成 libraries/cache/world），属正常。' -ForegroundColor DarkGray
        Write-Host '      这些文件都被 .gitignore 排除：不会进仓库，换机器请重跑本脚本。' -ForegroundColor DarkGray
    }
    exit 0
}

Write-Host '      还有未满足项 —— 按上面每条 FAIL 后面的「修法」处理，然后重跑本脚本。' -ForegroundColor Yellow
Write-Host '      完整说明见 README「从零供给（provision.ps1）」或 docs/audit-r6/fixes/ops.md。' -ForegroundColor Gray
exit 1

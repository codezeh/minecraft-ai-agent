<#
.SYNOPSIS
    Docker 部署的前置检查（R6 #52）：宿主机缺文件时 docker 只会"静默建目录"。
.DESCRIPTION
    docker compose 把 ./keys.json、./settings.js 之类 bind-mount 进容器。宿主侧**不存在**时，
    docker 会把它建成一个**目录** => 容器里 readFileSync 得到 EISDIR，报错文本像"文件坏了"，
    而不像"你没建这个文件"。compose 本身没有 test -f 的能力，所以这一步放在这里。
.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\docker-preflight.ps1
.NOTES
    退出码：0 = 可以 up；1 = 有硬前置缺失（已打印修法）。只读，不改任何东西。
#>
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$mc = Join-Path $root 'mindcraft'
$bad = 0

function Write-Ok2([string]$m)   { Write-Host ("  ok    " + $m) -ForegroundColor Green }
function Write-Bad2([string]$m)  { Write-Host ("  MISS  " + $m) -ForegroundColor Red }
function Write-Warn2([string]$m) { Write-Host ("  warn  " + $m) -ForegroundColor Yellow }

Write-Host 'Docker 部署前置检查（R6 #52）' -ForegroundColor Cyan

foreach ($rel in @('settings.js', 'keys.json')) {
    $p = Join-Path $mc $rel
    if (-not (Test-Path -LiteralPath $p)) {
        Write-Bad2 "mindcraft/$rel 不存在（compose 会把它建成目录，容器里报 EISDIR）"
        Write-Host "        修法：cp mindcraft/keys.example.json mindcraft/keys.json，再填 API key" -ForegroundColor Yellow
        $bad++
    } elseif ((Get-Item -LiteralPath $p).PSIsContainer) {
        Write-Bad2 "mindcraft/$rel 是**目录**（多半就是之前 compose 建的坑），必须是文件"
        Write-Host "        修法：rmdir mindcraft/$rel 后按上面新建文件" -ForegroundColor Yellow
        $bad++
    } else { Write-Ok2 "mindcraft/$rel（文件）" }
}

# 阶段 3（2026-11-12）：世界目录现在是**必挂**的 —— world_id 的 sidecar 跟着存档走。
# 不挂 ⇒ sidecar 落在容器可写层 ⇒ 重建容器 = 新 world_id ⇒ 板/队伍"看起来被清空"。
foreach ($rel in @('../data/server/world')) {
    $p = Join-Path $mc $rel
    if (-not (Test-Path -LiteralPath $p)) {
        Write-Bad2 "$rel 不存在（compose 会静默建**空目录**，世界就空了；且 world_id 会重新生）"
        Write-Host "        修法：确认服务端存档位置，或在 docker-compose.yml 里把 MC_WORLD_DIR 与挂载源改成真实存档目录" -ForegroundColor Yellow
        $bad++
    } elseif (-not (Get-Item -LiteralPath $p).PSIsContainer) {
        Write-Bad2 "$rel 是文件，应为目录（存档目录）"
        $bad++
    } else { Write-Ok2 "$rel（存档目录，已挂载源存在）" }
}

foreach ($rel in @('profiles', 'bots')) {
    $p = Join-Path $mc $rel
    if (-not (Test-Path -LiteralPath $p)) {
        Write-Bad2 "mindcraft/$rel 不存在（compose 会静默建空目录）"
        Write-Host "        修法：mkdir mindcraft/$rel 并按 README 放入人设/世界数据" -ForegroundColor Yellow
        $bad++
    } elseif (-not (Get-Item -LiteralPath $p).PSIsContainer) {
        Write-Bad2 "mindcraft/$rel 是文件，应为目录"
        $bad++
    } else { Write-Ok2 "mindcraft/$rel（目录）" }
}

# ─────────────────────────────────────────────────────────────────────────────
# OPS-20（2026-11-15 审计）：**可写性**探测 —— 存在 ≠ 能写
#
# 为什么必须在这里查：容器以 uid 1000（Dockerfile 的 `USER node`）写这几个宿主目录。
#   · Docker Desktop（Windows/macOS）：bind mount 走 9p/virtiofs，属主被映射 ⇒ 一般能写。
#   · **原生 Linux 宿主**：若目录属主不是 1000（例如 root 或你的登录用户），容器内 node
#     写不进去 ⇒ world-id.json 写不出、board.sqlite 打不开。症状与「挂载丢了」**一模一样**
#     （world_id 每次重建都换、板与队伍看起来被清空），照着挂载去查会查错方向。
# 上面那些循环只 `Test-Path`，对这种情况是绿的 —— 修前正是如此。
#
# 探测方式：在目录里真建一个文件、写 1 字节、再删掉（建/删都成功才算可写）。
# 局限（诚实交代）：这个探测是**用当前 Windows/登录用户**跑的，它证明"目录本身可写"，
#   不能直接证明"容器里的 uid 1000 可写"（在 Linux 上这两者可能不同）。所以下面还有一步：
#   在 PowerShell Core + Linux 上读目录属主 uid，与容器 uid 1000 比对。
# ─────────────────────────────────────────────────────────────────────────────
function Test-DirWritable {
    param([string]$Path)
    $probe = Join-Path $Path ('.mc-write-probe-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    try {
        $fs = [System.IO.File]::Open($probe, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        try { $fs.WriteByte(0x30) } finally { $fs.Dispose() }
        Remove-Item -LiteralPath $probe -Force -ErrorAction Stop
        return $true
    }
    catch {
        try { if (Test-Path -LiteralPath $probe) { Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue } } catch { }
        Write-Host ('        底层报错：' + $_.Exception.Message) -ForegroundColor DarkGray
        return $false
    }
}

# 目录属主 uid（只有 PowerShell Core + 有 stat 时才可用；PS 5.1/Windows 返回 $null）
function Get-DirOwnerUid {
    param([string]$Path)
    if ($PSVersionTable.PSEdition -ne 'Core') { return $null }
    if (-not (Get-Command stat -ErrorAction SilentlyContinue)) { return $null }
    try {
        $u = & stat -c '%u' -- $Path 2>$null
        if ($LASTEXITCODE -eq 0 -and "$u" -match '^\d+$') { return [int]$u }
    }
    catch { }
    return $null
}

$onLinux = $false
if (Get-Variable -Name IsLinux -ErrorAction SilentlyContinue) { $onLinux = [bool]$IsLinux }

$containerUid = 1000   # Dockerfile: `USER node`（node 用户 uid 1000）
$rwMounts = @(
    @{ Rel = '../data/server/world';        Why = '存档目录：world-id.json sidecar 与区块数据' },
    @{ Rel = 'bots';                   Why = 'bots 数据与任务板库 _worlds/<id>/_board/board.sqlite' },
    @{ Rel = 'profiles';               Why = 'bot 人设/权限（compose 里是 rw 挂载）' },
    @{ Rel = 'services/viaproxy';      Why = 'viaproxy 唯一可写目录（read_only 根下只开放这里）' }
)
foreach ($m in $rwMounts) {
    $p = Join-Path $mc $m.Rel
    if (-not (Test-Path -LiteralPath $p)) {
        # 存在性由上面的循环负责；这里只管「存在之后能不能写」。缺了就跳过，别重复报错。
        Write-Host ("  skip  " + $m.Rel + "（目录不存在，可写性无从谈起）") -ForegroundColor DarkGray
        continue
    }
    if (Test-DirWritable -Path $p) {
        Write-Ok2 ("" + $m.Rel + "（可写：已建/删探测文件；" + $m.Why + "）")
    }
    else {
        Write-Bad2 ("" + $m.Rel + " **不可写** —— 容器内以 uid $containerUid 写这里，必然失败（" + $m.Why + "）")
        Write-Host ('        修法（Linux 宿主，二选一）：a) chown -R {0}:{0} "<上面这个目录>"；b) 让容器以宿主属主运行 —— 在 mindcraft/docker-compose.yml 里给 mindcraft 取消注释 user: "${HOST_UID:-1000}:${HOST_GID:-1000}"，并 export HOST_UID=$(id -u) HOST_GID=$(id -g)（详见该文件 OPS-20 注释）。' -f $containerUid) -ForegroundColor Yellow
        Write-Host '        注意：不要用「把目录设成 777」来绕过 —— 那是把存档交给本机任何用户。' -ForegroundColor Yellow
        $bad++
    }
    if ($onLinux) {
        $owner = Get-DirOwnerUid -Path $p
        if ($null -ne $owner -and $owner -ne 0 -and $owner -ne $containerUid) {
            Write-Warn2 ("" + $m.Rel + " 的属主 uid = $owner，而容器内是 $containerUid —— 原生 Linux 上这会写不进去（Docker Desktop 上无此问题）")
            Write-Host ('        修法：chown -R {0}:{0} "<上面这个目录>"，或用 compose 的 user: "${HOST_UID:-1000}:${HOST_GID:-1000}" 让容器跟着宿主属主走。' -f $containerUid) -ForegroundColor Yellow
        }
    }
}
if (-not $onLinux) {
    Write-Host '  note  上面是"用当前用户"做的可写探测；Docker Desktop（Windows/macOS）上 bind mount 属主被映射，容器内 uid 1000 通常能写，无需 chown。' -ForegroundColor DarkGray
    Write-Host '        原生 Linux 宿主请以 PowerShell Core 跑本脚本，它会额外比对目录属主 uid 与容器 uid 1000。' -ForegroundColor DarkGray
}

if (-not $env:MINDSERVER_TOKEN) {
    Write-Warn2 'MINDSERVER_TOKEN 未设置：compose 会立刻报错（这是有意的，别改）。'
    Write-Host '        例：export MINDSERVER_TOKEN=$(openssl rand -hex 24)   # 任意长度都可以' -ForegroundColor Yellow
}

if (-not (Test-Path -LiteralPath (Join-Path $mc 'web-dist/MANIFEST.json'))) {
    Write-Bad2 'mindcraft/web-dist/MANIFEST.json 不存在：镜像构建期的产物校验必然失败'
    Write-Host '        修法：在仓库根跑 scripts\release.ps1（清单的唯一写者）' -ForegroundColor Yellow
    $bad++
} else { Write-Ok2 'mindcraft/web-dist/MANIFEST.json' }

if ($bad -gt 0) {
    Write-Host ''
    Write-Host ("结果：{0} 项硬前置缺失 —— 现在 docker compose up 会得到误导性报错。" -f $bad) -ForegroundColor Red
    exit 1
}
Write-Host ''
Write-Host '结果：前置齐全，可以 docker compose up。' -ForegroundColor Green
exit 0

# Minecraft AI 陪玩面板 —— 一键启动
# 由 启动面板.bat 调起。所有中文都在这里（UTF-8+BOM），cmd 那层只留 ASCII。
#
# 设计要点（都是实测踩出来的）：
#  1. 只看端口不够：Paper 在插件加载前就监听端口，bot 6s 冲进去会被
#     "Took too long to log in" 踢掉 → 必须等日志出现 `Done (xx.xxxs)!`
#  2. 上一个服关服要等 chunk 系统停（实测 10s+），端口关了进程可能还在。
#     抢端口会启动失败 → 启动前先等旧 java 退干净
#  3. 日志全部重定向到文件：弹窗里看不到的错，这里能自己打印出来
#  4. ★ t34：本脚本有演练模式。-DryRun 或 MC_PANEL_NO_SPAWN=1 ⇒ 走完全部前置检查
#     （JDK / Node / server.jar / 旧 java / 端口 / 目录），但**一个进程都不 spawn**
#     （java、node、浏览器都不起），只打印『将要执行的命令 + 工作目录 + 端口』，然后 exit 0。
#     用途：验证面板脚本本身（编码/语法/依赖/路径）而不产生任何副作用。
#     ⚠ 生产启动**不要**带它。用法：
#       powershell -NoProfile -ExecutionPolicy Bypass -File scripts\start-panel.ps1 -DryRun
#       $env:MC_PANEL_NO_SPAWN='1'; .\启动面板.bat

param(
    [switch]$DryRun,
    # ★ R7 第 1 项：显式逃生门。默认**不放行** —— 门禁结论为 block 时脚本 exit 1；
    #   只有显式带上本参数，才会打印红字风险声明后继续（见下方「RCON 暴露」门禁段）。
    [switch]$AllowUnprotectedRcon,
    # ★ SEC-03/OPS-08：ACL 门禁的对称逃生门。与 -AllowUnprotectedRcon 同款语义：
    #   默认不放行（体检非 0 一律 exit 1），只有显式带上才打印红字风险声明后继续。
    [switch]$AllowUnprotectedAcl
)

# 演练判定：参数优先，其次环境变量（任一成立即演练）
$dryRun = [bool]$DryRun -or ($env:MC_PANEL_NO_SPAWN -eq '1')

# ★ OPS-19 返工（t20，2026-11-15）：`Continue` → `Stop`。
#   以前这里是 **Continue**：`scripts/lib/*.ps1` 全部**不设** $ErrorActionPreference（dot-source，
#   随调用方），于是 lib 与内联逻辑里的任何**非终止**错误都被吞掉继续执行 —— "中间失败了还一路
#   跑到底、最后打印已启动完成"正是这类脚本最危险的假象（stop-panel 上一轮已按同一口径改成 Stop，
#   本脚本是最后一个例外）。
#   口径：默认 Stop（fail fast），**确实允许失败继续的点**逐个显式标注（-ErrorAction SilentlyContinue
#   或 try/catch），下面每处都写了理由 —— 不做"全局放宽"。
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# ★ OPS-19 返工（t20）：交互式"按回车"只有这一个实现。
#   为什么必须收口：Read-Host 在非交互环境（计划任务、CI、把 .bat 挂到别的调度器、stdin 被重定向、
#   远程/无控制台会话）会**永久阻塞**或读到空串。本脚本原来有 6 处裸 Read-Host，等于每次失败路径
#   都可能在没人看的窗口上挂死 —— 卡死比报错难查得多。
#   判据三条（与 scripts/stop-panel.ps1 的 Wait-EnterIfInteractive 完全一致）：演练不问；stdin 被
#   重定向不问；不是交互会话不问。任一条成立 ⇒ 跳过，并留一行说明（不静默消失）。
function Wait-EnterIfInteractive {
    param([string]$Prompt = '按回车关闭')
    if ($dryRun) {
        Write-Host ('      [跳过等待] 演练模式（-DryRun / MC_PANEL_NO_SPAWN=1），不阻塞：' + $Prompt) -ForegroundColor DarkGray
        return
    }
    try {
        if ([Console]::IsInputRedirected) {
            Write-Host ('      [跳过等待] stdin 被重定向（非交互调用），不阻塞：' + $Prompt) -ForegroundColor DarkGray
            return
        }
        if (-not [Environment]::UserInteractive) {
            Write-Host ('      [跳过等待] 当前不是交互式会话，不阻塞：' + $Prompt) -ForegroundColor DarkGray
            return
        }
    } catch {
        Write-Host ('      [跳过等待] 无法判定是否交互式（' + $_.Exception.Message + '），不阻塞：' + $Prompt) -ForegroundColor DarkGray
        return
    }
    try { Read-Host $Prompt | Out-Null } catch { }
}

$root  = Split-Path -Parent $PSScriptRoot
# ★ R7 第 5 项：这行原来是 $node = 'D:\Node\node.exe' —— 把一台开发机的路径硬编码进仓库，
#   换机必挂，而且从不校验版本。现在 Node 由 scripts/lib/node_toolchain.ps1 解析
#   （MC_NODE_EXE → PATH → .tools\node*\node.exe），并在环境检查段真的执行 node --version
#   要求 major >= 22。下方 $node 是**解析结果**，不再是常量。
$panel = 'http://localhost:8080/console'
$logDir = Join-Path $root 'logs'
if (-not (Test-Path $logDir)) {
    # ★ t20：EAP=Stop 之后这里会真的抛 —— 日志目录建不出来就别假装能启动（"日志全部重定向到
    #   文件"是本脚本的设计前提，建不出来等于后面所有诊断信息都没有）。给出人能照做的修法再退。
    try {
        New-Item -ItemType Directory -Path $logDir -Force -ErrorAction Stop | Out-Null
    } catch {
        Write-Host ("  [错误] 无法创建日志目录：$logDir") -ForegroundColor Red
        Write-Host ('         原因：' + $_.Exception.Message) -ForegroundColor Yellow
        Write-Host '         修法：给当前账户该目录的写权限，或删掉同名文件后重跑。' -ForegroundColor Yellow
        Wait-EnterIfInteractive
        exit 1
    }
}
$srvOut = Join-Path $logDir 'server-console.log'
$mcOut  = Join-Path $logDir 'mindcraft-console.log'

function Write-Step($n, $text) { Write-Host "[$n] $text" -ForegroundColor Cyan }
function Write-Ok($text)       { Write-Host "      $text" -ForegroundColor Green }
function Write-Warn2($text)    { Write-Host "      $text" -ForegroundColor Yellow }
function Write-Bad($text)      { Write-Host "      $text" -ForegroundColor Red }

# 演练模式专用输出：[DRYRUN] 前缀 + 将要执行的命令/工作目录（便于脚本化 grep 与人工核对）
function Write-DryRun([string]$text) { Write-Host ("      [DRYRUN] " + $text) -ForegroundColor Magenta }

# ★ t34：防误起生产服的自检 —— 在任何 spawn 之前把「谁 / 在哪 / 什么时候」打进输出，
#   让日志本身成为证据链（T32 §8 的要求）。
function Write-SpawnContext([string]$what, [string]$workDir) {
    Write-Host ("      [ctx] " + $what + "   cwd=" + $workDir) -ForegroundColor DarkGray
    Write-Host ("      [ctx] 启动者=" + $env:USERNAME + "   时间=" + (Get-Date).ToString("o")) -ForegroundColor DarkGray
    $latestLog = Join-Path $workDir "logs\latest.log"
    if (Test-Path -LiteralPath $latestLog) {
        # ★ t20：EAP=Stop 之后，Test-Path 与 Get-Item 之间的竞态（日志被轮转/删除）会变成
        #   终止错误。这里只是"打印上下文"，绝不能因为它而拒绝启动 ⇒ 显式容错。
        try {
            $fi = Get-Item -LiteralPath $latestLog -ErrorAction Stop
            Write-Host ("      [ctx] 该目录 logs\latest.log 上次写入=" + $fi.LastWriteTime.ToString("o") + "  (" + $fi.Length + " B)") -ForegroundColor DarkGray
        } catch {
            Write-Host ('      [ctx] 读不到 logs\latest.log（' + $_.Exception.Message + '）') -ForegroundColor DarkGray
        }
    }
}

# ★ R6 #44/#49/#56（2026-11-11）：三条「没成功也报成功」的判据、bot 进游戏判定、
#   「被服务的产物 vs 被校验的产物」比对，全部收进 scripts/lib/panel_guard.ps1。
#   理由：这些判据以前是内联的 Write-Ok，除了真起一个服之外无法验证；而 ops-regression
#   只能 grep 标识符（正是 #56 点名的「文本正则门禁」）。搬到 lib 之后，回归门禁可以
#   **真的 dot-source 并喂假事实**，判据翻回「成功」就会红。
$guardLib = Join-Path $PSScriptRoot 'lib\panel_guard.ps1'
if (-not (Test-Path -LiteralPath $guardLib)) {
    Write-Bad "[错误] 缺少判据库：$guardLib"
    Write-Bad '        修法：从仓库重新检出 scripts/lib/panel_guard.ps1。'
    exit 1
}
. $guardLib

# ★ P2-7："这个 java 是不是本项目服务端"只有一份判据（scripts/lib/server_proc.ps1）。
$procLib = Join-Path $PSScriptRoot 'lib/server_proc.ps1'
if (-not (Test-Path -LiteralPath $procLib)) { Write-Bad "[错误] 缺少进程判据库：$procLib"; exit 1 }
. $procLib

# ★ R7 第 5 项：Node 的候选顺序与版本判定也是判据库（scripts/lib/node_toolchain.ps1）。
#   Get-NodeCandidates 是纯路径逻辑（不执行 node），所以 ops-regression 能离线断言顺序；
#   Resolve-NodeExe 才真的跑 node --version。
$nodeLib = Join-Path $PSScriptRoot 'lib/node_toolchain.ps1'
if (-not (Test-Path -LiteralPath $nodeLib)) {
    Write-Bad "[错误] 缺少 Node 判据库：$nodeLib"
    Write-Bad '        修法：从仓库重新检出 scripts/lib/node_toolchain.ps1。'
    exit 1
}
. $nodeLib

function Test-Port([int]$port) {
    $c = New-Object Net.Sockets.TcpClient
    try { $c.Connect('127.0.0.1', $port); return $true }
    catch { return $false }
    finally { try { $c.Dispose() } catch { } }
}

function Show-Tail([string]$file, [int]$n = 15) {
    if (Test-Path $file) {
        Write-Host "      ---- $file 末尾 ----" -ForegroundColor DarkGray
        Get-Content $file -Tail $n -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "      $_" -ForegroundColor DarkGray }
    }
}

# 有没有还在跑的**本项目** server.jar 进程 —— 判据只有一份：scripts/lib/server_proc.ps1（P2-7）。
# 只认 `<root>\server\server.jar` 绝对路径：别的目录的 server.jar（别人的 MC）不算本项目。
function Get-ServerJava {
    param([string]$ProjectRoot)
    if (-not $ProjectRoot) { $ProjectRoot = $root }
    # 没匹配时回 $null（不是空数组）：下游用 `$null -eq (Get-ServerJava)` 判"进程已退出"。
    $own = @(Get-OwnServerJava -ProjectRoot $ProjectRoot)
    if ($own.Count -eq 0) { return $null }
    return $own
}

function Wait-Port([int]$port, [int]$seconds, [string]$label) {
    $elapsed = 0
    while ($elapsed -lt $seconds) {
        if (Test-Port $port) { Write-Ok "$label 端口已就绪（${elapsed}s）"; return $true }
        Start-Sleep -Seconds 2
        $elapsed += 2
        Write-Host '.' -NoNewline -ForegroundColor DarkGray
    }
    Write-Host ''
    Write-Bad "[错误] 等了 $seconds 秒 $label 端口还没起"
    return $false
}

# 等 Paper 输出 Done（认本次启动后写过的 latest.log）
function Wait-ServerReady([datetime]$launchedAt, [int]$seconds) {
    $log = Join-Path $root 'server\logs\latest.log'
    $elapsed = 0
    while ($elapsed -lt $seconds) {
        if ($null -eq (Get-ServerJava)) {
            Write-Host ''
            Write-Bad '[错误] 服务器进程已经退出了，没能启动成功'
            Show-Tail $srvOut 20
            return $false
        }
        if (Test-Path $log) {
            # ★ t20：EAP=Stop 之后 Test-Path → Get-Item 之间的竞态（Paper 轮转 latest.log）
            #   会抛终止错误。这里是**等待循环**，单次读不到应当继续轮询（continue），不是启动失败。
            $f = $null
            try { $f = Get-Item $log -ErrorAction Stop } catch { $f = $null }
            if ($f -and $f.LastWriteTime -gt $launchedAt) {
                $tail = Get-Content $log -Tail 300 -ErrorAction SilentlyContinue
                if ($tail -match 'Done \([\d.]+s\)!') {
                    Write-Ok "服务器已完全加载（${elapsed}s）"
                    Start-Sleep -Seconds 2
                    return $true
                }
            }
        }
        Start-Sleep -Seconds 2
        $elapsed += 2
        Write-Host '.' -NoNewline -ForegroundColor DarkGray
    }
    Write-Host ''
    Write-Bad "[错误] 等了 $seconds 秒还没看到 Done"
    Show-Tail $srvOut 20
    return $false
}

# 等 bot 真的进游戏（mindcraft 输出 spawned.）
#
# ★ R6 #44（2026-11-11）：实现搬到 lib/panel_guard.ps1 的 Wait-BotSpawned ——
#   唯一的行为变化是**超时返回 $false**。原来这里超时也 `return $true` ⇒
#   调用点 `if (-not (Wait-BotSpawned 120)) { exit 1 }` 永远不触发，
#   脚本会在一只没进游戏的 bot 上打印「已启动完成」。
#   现在 spawned / 明确失败 / 超时 三态由 Get-BotSpawnHint 判定，超时按失败收尾。

function Find-Java {
    $tools = Join-Path $root '.tools'
    if (Test-Path $tools) {
        foreach ($d in Get-ChildItem $tools -Directory -ErrorAction SilentlyContinue) {
            if ($d.Name -notmatch '^jdk') { continue }
            $j = Join-Path $d.FullName 'bin\java.exe'
            if (Test-Path $j) { return $j }
        }
    }
    return $null
}

Write-Host '============================================================' -ForegroundColor DarkCyan
Write-Host '    Minecraft AI 陪玩面板   一键启动' -ForegroundColor White
Write-Host '============================================================' -ForegroundColor DarkCyan
Write-Host ''

# ---------- 环境检查 ----------
$java = Find-Java
# ★ R6 #7（2026-11-10）：这三条报错以前只报"缺什么"，不说"怎么补" —— 干净 clone 里
#   这三样必然都缺（.gitignore 排除 .tools/ 与 *.jar；server.properties 只跟踪 .example），
#   用户只能自己猜。现在每条都指向唯一供给入口 scripts\provision.ps1。
if (-not $java)               {
    Write-Bad '[错误] 找不到 JDK（.tools\jdk-*\bin\java.exe）'
    Write-Bad '        修法（一次性供给）：powershell -NoProfile -ExecutionPolicy Bypass -File scripts\provision.ps1 -DryRun'
    Write-Bad '        照它的输出做完再重跑本脚本（说明见 README「从零供给（provision.ps1）」）。'
    exit 1
}
# ★ R7 第 5 项：Node 解析 + 版本门禁（原来是 Test-Path 'D:\Node\node.exe'，换机即挂）。
#   候选顺序见 scripts/lib/node_toolchain.ps1：
#     MC_NODE_EXE → PATH 上的 node → <仓库>\.tools\node*\node.exe → <仓库>\.tools\node.exe
#   这里会真的执行一次 `node --version`（只读探针、瞬间退出）。演练模式下也照跑：
#   演练的意义正是"在没有副作用的前提下验证工具链"，而"路径存在"证明不了版本够。
$nodeState = Resolve-NodeExe -Root $root -Override $env:MC_NODE_EXE -MinMajor 22
if (-not $nodeState.Ok) {
    Write-Bad '[错误] 找不到可用的 Node（mindcraft/ 要求 major >= 22）'
    Write-Bad ('        原因：' + $nodeState.Reason)
    Write-Bad ('        MC_NODE_EXE 当前值：' + $(if ($env:MC_NODE_EXE) { $env:MC_NODE_EXE } else { '未设置' }))
    Write-Bad '        修法：装 Node.js 22+ 并加入 PATH；或解压到 <仓库>\.tools\node-<版本>\ ；'
    Write-Bad '              或设环境变量 MC_NODE_EXE 指向 node.exe 后重开本窗口。'
    exit 1
}
$node = $nodeState.Path
# 启动前打一行"用的哪个 node／什么版本／从哪来"—— 换机排障第一现场就是它（第 5 项要求）。
Write-Ok ('node：' + $nodeState.Path + '   版本=' + $nodeState.Version + '   来源=' + $nodeState.Source)
if (-not (Test-Path (Join-Path $root 'server\server.jar'))) {
    Write-Bad '[错误] 找不到 server\server.jar'
    Write-Bad '        修法（一次性供给）：powershell -NoProfile -ExecutionPolicy Bypass -File scripts\provision.ps1'
    Write-Bad '        它会按 server\.paper-url 下载并按 sha256 校验（离线可用 -JarFile <本地 jar>）。'
    exit 1
}

# ---------- 前置门禁：RCON 暴露（第 1 项：fail closed）----------
# 事实（读代码 + 读配置得到，不是推测）：Paper 1.21.8 没有独立的 rcon 绑定参数，RCON 只能
#   跟 server-ip 走；本机 server-ip 为空 ⇒ RCON 监听 0.0.0.0:25575 ⇒ 同网段任何机器都能连。
#   唯一"不连带收窄 25565"的缓解是防火墙规则 deny-rcon-25575-in，而它**不入库、换机即失效**。
#
# R6 #48 只做到"提示"：退出码 1/2 都只是 Write-Warn2 然后照常启动 —— 明知 25575 裸奔也起。
# 现在改成**门禁**：判据在 scripts/lib/rcon_exposure.ps1（纯函数，可离线喂假事实测），
# 这里只做 I/O：读 server.properties → 跑只读自检 → 交给判据 → 结论 block 就 exit 1。
$rconLib = Join-Path $PSScriptRoot 'lib/rcon_exposure.ps1'
if (-not (Test-Path -LiteralPath $rconLib)) {
    Write-Bad "[错误] 缺少 RCON 判据库：$rconLib"
    Write-Bad '        修法：从仓库重新检出 scripts/lib/rcon_exposure.ps1。'
    exit 1
}
. $rconLib

$rconProps = Join-Path $root 'server\server.properties'
$rconBinding = Read-RconBinding -PropertiesPath $rconProps

# 读不到文件时不许假装"RCON 没开"：Known=$false + Reason 会作为事实交给判据，
# 判据只有在"防火墙也确认有效"时才肯放行（否则同样 block）。
if (-not $rconBinding.Known -and $rconBinding.Reason) {
    Write-Warn2 '[注意] 无法确认 RCON 绑定（不当作"已关闭"处理）：'
    Write-Warn2 ('        ' + $rconBinding.Reason)
}

$rconDenyScript = Join-Path $PSScriptRoot 'deny-rcon-25575-in.ps1'
$rconVerifyExit = -1          # -1 = 没跑/跑不起来 ⇒ 判据按"无法判定"处理（= block）
if ($rconBinding.Enabled -and $rconBinding.BindAll) {
    if (Test-Path -LiteralPath $rconDenyScript) {
        & powershell -NoProfile -ExecutionPolicy Bypass -File $rconDenyScript -Verify | Out-Null
        $rconVerifyExit = $LASTEXITCODE
    } else {
        # 自检脚本缺失 = "无法判定"，不是"已保护" ⇒ 交给判据 block，绝不静默跳过。
        Write-Warn2 '[注意] 找不到 RCON 自检脚本，按"无法判定"处理（绝不当作已保护）：'
        Write-Warn2 ('        ' + $rconDenyScript)
        $rconVerifyExit = -1
    }
}

$rconFacts = [ordered]@{
    BindingKnown   = $rconBinding.Known
    PropertiesPath = $rconProps
    ActiveProfiles = @()
}
$rconGate = Resolve-RconExposureGate -Enabled $rconBinding.Enabled -BindAll $rconBinding.BindAll -VerifyExitCode $rconVerifyExit -Facts $rconFacts

if ($rconGate.Action -eq 'ok') {
    # 放行的三种情形分开说清楚（判据库的 Reasons 是 ASCII，这里给中文归纳）。
    if (-not $rconBinding.Known) {
        Write-Ok 'RCON 门禁：读不到 server.properties，但防火墙规则已验证在当前网络下生效 —— 25575 被覆盖'
    } elseif (-not $rconBinding.Enabled) {
        Write-Ok 'RCON 门禁：enable-rcon 不是 true —— 25575 不监听，无需防火墙规则'
    } elseif (-not $rconBinding.BindAll) {
        Write-Ok ('RCON 门禁：server-ip 已收窄到具体网卡（端口 ' + $rconBinding.Port + '），不是 0.0.0.0，无需防火墙规则')
    } else {
        Write-Ok ('RCON 门禁：enable-rcon=true 且 server-ip 为空，但防火墙规则 deny-rcon-25575-in 已在当前网络下验证生效（端口 ' + $rconBinding.Port + '）')
    }
} else {
    Write-Host ''
    Write-Bad '[门禁] RCON 暴露未收敛 —— 拒绝启动（不把"没验证"当"已保护"）。'
    Write-Bad ('        自检退出码：' + $rconVerifyExit + '（0 有效 / 1 规则缺失 / 2 形态错 / 3 当前网络下不生效 / 4 无法判定）')
    foreach ($r in @($rconGate.Reasons)) { Write-Bad ('        · ' + $r) }
    Write-Host ''
    Write-Warn2 '        判据库给出的可行修法：'
    foreach ($h in @($rconGate.Hints)) { Write-Warn2 ('        - ' + $h) }

    # 把自检脚本的原始输出直接打到控制台（不经管道捕获，中文才不会乱码）：
    # 里面带着实际的 Profile / Enabled 值 —— 那正是排障要看的第一现场。
    if (Test-Path -LiteralPath $rconDenyScript) {
        Write-Warn2 '        下面是自检脚本的原始输出（含实际 Profile/Enabled 值）：'
        & powershell -NoProfile -ExecutionPolicy Bypass -File $rconDenyScript -Verify
    }

    if ($AllowUnprotectedRcon) {
        Write-Host ''
        Write-Host '  ============================================================' -ForegroundColor Red
        Write-Host '  [风险] -AllowUnprotectedRcon 已生效：正在明确接受 RCON 暴露。' -ForegroundColor Red
        Write-Host '         RCON 25575 仍可能从**其它入站路径**访问（同网段机器、手机热点、' -ForegroundColor Red
        Write-Host '         路由器端口映射、VPN、以及任何绕开这条规则的网络配置）。' -ForegroundColor Red
        Write-Host '         这条防火墙规则只拦走 Windows 防火墙栈的流量；它既不加密，也不改变' -ForegroundColor Red
        Write-Host '         Paper 仍然 Listen 在 0.0.0.0:25575 的事实。仅在你**明确接受**该风险时使用。' -ForegroundColor Red
        Write-Host '         正路：双击「收紧RCON.bat」重装规则后，不带本参数重跑。' -ForegroundColor Red
        Write-Host '  ============================================================' -ForegroundColor Red
        Write-Host ''
    } else {
        Write-Host ''
        Write-Bad '        修法（任选其一，推荐第 1 条）：'
        Write-Bad '          1) 双击仓库根的「收紧RCON.bat」重装一次防火墙规则（需要一次 UAC，幂等），然后重跑本脚本；'
        Write-Bad '          2) 把 server\server.properties 的 enable-rcon 改成 false（代价：停止面板.bat 失去 RCON 优雅关服）；'
        Write-Bad '          3) 明确接受风险时加参数 -AllowUnprotectedRcon（会打印红字风险声明后继续）。'
        if ($dryRun) {
            Write-Host ''
            Write-Bad '        [DRYRUN] 这是门禁的真实结论（与是否 spawn 无关），因此演练同样以 exit 1 结束。'
        }
        exit 1
    }
}

# ---------- 前置门禁：凭据/配置/提权目录的 ACL 覆盖面（R6 #55 → SEC-03 / OPS-08）----------
# R6 #55 只做到"体检后提醒"，而且**只认退出码 3** —— 4（复验后仍有过宽 ACE）、5（加固把应用
# 自己锁在外面）、1（体检根本没跑完/解析失败/未知）全部静默放过，于是"体检红→警告→照常启动"
# 变成稳态。OPS-08 点名的就是它。现在与上面的 RCON 门禁同款 fail closed：
#   · 非 0 一律阻断启动（exit 1），按退出码分类说明判据与修法；
#   · 体检的**原始输出**直接回放到控制台（去掉原来的 `| Out-Null`：吞掉输出等于让用户
#     在"起不来"的时候看不到为什么）；
#   · 对称逃生门 -AllowUnprotectedAcl（默认不放行，行为与 -AllowUnprotectedRcon 一致）。
$aclScript = Join-Path $PSScriptRoot 'harden-credentials-acl.ps1'
Write-Host '--- 前置门禁：凭据/配置 ACL 体检（只读，不改 ACL）---' -ForegroundColor DarkCyan
if (-not (Test-Path -LiteralPath $aclScript)) {
    # 脚本缺失 = 无法体检。这里不阻断（缺文件属仓库完整性问题，另有检出/发布链负责），
    # 但必须说清"这次没验证"，绝不静默当成"已收口"。
    Write-Warn2 '[注意] 找不到 ACL 体检脚本，本次**没有**验证凭据/配置的收口状态：'
    Write-Warn2 ('        ' + $aclScript)
    Write-Warn2 '        修法：从仓库重新检出 scripts\harden-credentials-acl.ps1。'
} else {
    $aclCode = -1
    & powershell -NoProfile -ExecutionPolicy Bypass -File $aclScript
    $aclCode = $LASTEXITCODE
    if ($aclCode -eq 0) {
        Write-Ok 'ACL 门禁：凭据/配置/提权目录都已收口（体检 exit 0）'
    } else {
        Write-Host ''
        switch ($aclCode) {
            3 {
                Write-Bad '[门禁] 有凭据/配置仍对"本机其他账户"可读可写，或提权目录仍可写（体检 exit 3）。'
                Write-Bad '        这一类里最危险的是 server\plugins 可写 —— 往里投一个 jar 就能以你的身份执行任意代码。'
            }
            4 {
                Write-Bad '[门禁] 加固跑过但**没修干净**：复验后仍有过宽 ACE（体检 exit 4）。'
            }
            5 {
                Write-Bad '[门禁] 加固把**应用自己**锁在外面了：当前账户丢了读或写权限（体检 exit 5）。'
            }
            1 {
                Write-Bad '[门禁] ACL 体检**没能完成**（exit 1）：可读性未知，不能当作"已收口"。'
                Write-Bad '        常见原因：脚本解析失败、PowerShell 版本不符、或 Get-Acl 抛异常。'
            }
            default {
                Write-Bad ('[门禁] ACL 体检返回未知退出码 ' + $aclCode + '：同样按"未收口／无法判定"处理。')
            }
        }
        Write-Bad '        上面是体检的原始输出 —— 它列出的每个目标就是本脚本认定需要收口的范围。'
        Write-Host ''
        Write-Warn2 '        修法：'
        Write-Warn2 '          1) powershell -NoProfile -File scripts\harden-credentials-acl.ps1          # 先看清单与判据'
        Write-Warn2 '          2) powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Apply   # 真的收口（由你本人执行）'
        Write-Warn2 '          3) 之后**新增**的目标（新配置 / 新目录 / 每次重建的 token）都要重跑一次 -Apply'
        Write-Warn2 '          4) 回滚必须两条都做（只做第一条会**更宽**）：'
        Write-Warn2 '             icacls <目标> /inheritance:e'
        Write-Warn2 '             icacls <目标> /remove:g "<当前账户>" "NT AUTHORITY\SYSTEM" "BUILTIN\Administrators" "NT AUTHORITY\Authenticated Users"'
        Write-Warn2 '             或一条命令：powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Rollback'
        if (-not $AllowUnprotectedAcl) {
            Write-Host ''
            Write-Bad '        拒绝启动：不把"没体检过 / 没修干净"当成"已收口"。'
            if ($dryRun) {
                Write-Bad '        [DRYRUN] 这是门禁的真实结论（与是否 spawn 无关），因此演练同样以 exit 1 结束。'
            }
            exit 1
        }
        Write-Host ''
        Write-Host '  ============================================================' -ForegroundColor Red
        Write-Host '  [风险] -AllowUnprotectedAcl 已生效：正在明确接受"凭据/配置/提权目录未收口"。' -ForegroundColor Red
        Write-Host '         等于承认：同机的其他 Windows 账户可能读到控制台令牌 / API Key / RCON 口令，' -ForegroundColor Red
        Write-Host '         也可能往 server\plugins 投 jar，从而以你的身份执行任意代码。仅供排障时短暂使用。' -ForegroundColor Red
        Write-Host '         正路：跑一次 scripts\harden-credentials-acl.ps1 -Apply，再不带本参数重跑。' -ForegroundColor Red
        Write-Host '  ============================================================' -ForegroundColor Red
        Write-Host ''
    }
}

# ---------- 0) 构建并校验面板产物 ----------
# ★ R6 #44-①（2026-11-11）：原来这里直接 `node vite.js build`，失败只 Write-Warn2
#   「沿用上一次的 dist」，然后照常往下走并打印「已启动完成」—— 改过前端但没构建成功时，
#   服务的是旧 UI 而脚本说成功。现在构建失败 = 启动失败。
# ★ R6 #49（2026-11-11）：更重要的是**校验对象**。mindserver 本机实际服务
#   `web\dist`（候选 ②），而 release.ps1 只验证 `mindcraft\web-dist`。
#   以前这里直接把 vite 输出到 web\dist 且不做任何校验 ⇒ `release.ps1 -VerifyOnly`
#   的 ALL PASS 会被读成「你打开的面板是这个版本」，其实它证明的是另一个目录。
#   现在：构建/同步/打指纹/校验全部走 release.ps1 -SkipDocker（唯一产物写者），
#   再逐文件比对 web\dist 与 mindcraft\web-dist —— 被服务的那份必须就是被校验的那份。
Write-Step '0/4' '构建并校验面板产物（release.ps1 -SkipDocker）...'
$releasePs1 = Join-Path $root 'scripts\release.ps1'
$distIndex = Join-Path $root 'web\dist\index.html'
$shippedDist = Join-Path $root 'mindcraft\web-dist'
if (-not (Test-Path -LiteralPath $releasePs1)) {
    Write-Bad "[错误] 找不到发布脚本：$releasePs1"
    Write-Bad '        修法：从仓库重新检出 scripts/release.ps1（它是产物的唯一写者）。'
    exit 1
}

if ($dryRun) {
    Write-DryRun ('powershell -NoProfile -ExecutionPolicy Bypass -File "' + $releasePs1 + '" -SkipDocker    # 构建→同步→打指纹→校验（唯一产物写者）')
    Write-DryRun ('比对 "' + (Join-Path $root 'web\dist') + '" 与 "' + $shippedDist + '"（被服务的必须就是被校验的）')
} else {
    & powershell -NoProfile -ExecutionPolicy Bypass -File $releasePs1 -SkipDocker
    $buildCode = $LASTEXITCODE
    $buildOutcome = Resolve-BuildOutcome -ExitCode $buildCode -HasDist (Test-Path -LiteralPath $distIndex) -DistPath (Join-Path $root 'web\dist')
    if ($buildOutcome.Action -ne 'ok') {
        Write-Bad ('[错误] ' + $buildOutcome.Message)
        Write-Bad '        修法：单独跑 cd web; npm run build 看完整报错；或跑 scripts\release.ps1 -SkipDocker 看发布链的哪一步失败。'
        Write-Bad '        注意：此时不会启动任何东西 —— 宁可不启动，也不要在"不知道服务的是哪个版本"的状态下说已启动。'
        exit $buildOutcome.ExitCode
    }
    Write-Ok '面板产物已构建并通过发布链校验'

    $drift = @(Get-DistDrift -Left (Join-Path $root 'web\dist') -Right $shippedDist)
    if ($drift.Count -gt 0) {
        Write-Bad '[错误] web\dist 与 mindcraft\web-dist 不一致 —— 被服务的产物不是被校验的产物（#49）'
        foreach ($d in $drift | Select-Object -First 12) { Write-Bad ('        ' + $d) }
        Write-Bad '        修法：跑 scripts\release.ps1（不带 -SkipDocker 也行）把两边重新对齐；不要手工改产物。'
        exit 1
    }
    Write-Ok 'web\dist 与 mindcraft\web-dist 逐文件一致（被服务的就是被校验的那份）'
}

# ---------- 1) Minecraft 服务器 ----------
Write-Step '1/4' 'Minecraft 服务器'
# ★ R6 #44-③（2026-11-11）：原来「25565 有监听」就等于「本项目已在运行」。
#   8080 被别的服务占 ⇒ 面板不是本项目；25565 被别的整合包占 ⇒ 等的是别人的服。
#   现在：监听着还不够，必须**同时**存在本项目的 server.jar 进程（Get-ServerJava 按绝对路径匹配）。
$mcListening = Test-Port 25565
$mcState = Resolve-McPortState -Listening $mcListening -OurJavaPresent ([bool](Get-ServerJava)) -Port 25565
if ($mcState -eq 'ours') {
    Write-Ok '本项目服务端已在运行（25565 已监听，且是本项目的 server.jar），跳过'
} elseif ($mcState -eq 'foreign') {
    Write-Bad '[错误] 25565 已被**别的程序**占用：端口在监听，但找不到本项目的 server\server.jar 进程。'
    Write-Bad '        这不是"已启动"，也不是"本项目在跑"——继续下去只会连到别人的服务器上。'
    Write-Bad '        修法：netstat -ano | findstr :25565 找到 pid；若是别的整合包请先关掉，或改本项目端口。'
    exit 1
} else {
    $stale = Get-ServerJava
    if ($stale) {
        Write-Warn2 "检测到上一个服务器还在关闭中（pid=$($stale.ProcessId)），等它退干净…"
        $w = 0
        while ((Get-ServerJava) -and $w -lt 120) { Start-Sleep -Seconds 2; $w += 2; Write-Host '.' -NoNewline -ForegroundColor DarkGray }
        Write-Host ''
        if (Get-ServerJava) {
            Write-Bad "[错误] 等了 $w 秒旧服务器还没退，请手动关掉它的窗口再试"
            exit 1
        }
        Write-Ok "旧服务器已退出（${w}s）"
    }

    $srvDir = Join-Path $root 'server'
    Write-SpawnContext '将启动 Minecraft 服务端' $srvDir
    if ($dryRun) {
        Write-Ok '[DRYRUN] 本应启动（已短路，不会 spawn）'
        Write-DryRun ('Start-Process -FilePath "' + $java + '" -ArgumentList "-Xms1G","-Xmx2G","-XX:+UseG1GC","-jar","' + (Join-Path $srvDir 'server.jar') + '","nogui" -WorkingDirectory "' + $srvDir + '" -RedirectStandardOutput "' + $srvOut + '" -WindowStyle Hidden')
        Write-DryRun ('端口：25565（RCON 25575）')
    } else {
    Write-Ok '正在启动（冷启动约 15~40 秒）'
    $launchAt = Get-Date
    # ★ F1（真机验收发现）：`Get-ServerJava` 的判据要求命令行里出现**绝对**路径
    #   `<root>\server\server.jar`（OPS-009 为防误匹配别人目录的 jar），
    #   而这里原来传的是相对名 `server.jar` ⇒ 判据永假：冷启动被误判成"进程已退出"、
    #   热重跑被误判成"25565 被别的程序占用"。
    #   修法：先算成变量再传（不能把 (Join-Path ...) 直接塞进续行参数表，会打断续行）。
    $jarAbs = Join-Path $srvDir 'server.jar'
    Start-Process -FilePath $java `
        -ArgumentList '-Xms1G', '-Xmx2G', '-XX:+UseG1GC', '-jar', $jarAbs, 'nogui' `
        -WorkingDirectory $srvDir `
        -RedirectStandardOutput $srvOut `
        -RedirectStandardError (Join-Path $logDir 'server-console.err.log') `
        -WindowStyle Hidden | Out-Null
    if (-not (Wait-Port 25565 180 'Minecraft'))  { exit 1 }
    if (-not (Wait-ServerReady $launchAt 300))   { exit 1 }
    }
}

# ---------- 2) mindserver + bot ----------
Write-Step '2/4' 'mindserver + bot'
# ★ R6 #44-③（2026-11-11）：原来「8080 有监听」就等于「面板已在运行」。
#   8080 被别的服务占时，浏览器打开的是别人的页面，而脚本说"已启动完成"。
#   现在：探一次 GET /console，只认本项目 mindserver 的应答
#   （无 token 时它回 401 + "unauthorized: 需要握手 token…"；闸门放开时回 Vue 外壳）。
$panelListening = Test-Port 8080
$panelState = 'free'
if ($panelListening) {
    $probe = Get-PanelProbe -Port 8080
    $panelState = Resolve-PanelPortState -Listening $true -Probe $probe -Port 8080
}
if ($panelState -eq 'ours') {
    Write-Ok '本项目 mindserver 已在运行（8080 应答本项目握手门），跳过'
} elseif ($panelState -eq 'foreign') {
    Write-Bad '[错误] 8080 已被**别的东西**占用：端口在监听，但应答的不是本项目面板。'
    Write-Bad ("        探测结果：HTTP {0} {1}" -f $probe.Status, $(if ($probe.Ok) { '' } else { '（' + $probe.Error + '）' }))
    Write-Bad '        继续下去会在一个陌生页面上说"已启动完成"。请先让出 8080 再重跑。'
    exit 1
} else {
    # ★ F-REG-004（2026-11-06）：**启动前预检 mindcraft\node_modules**。
    #
    # 原来 0/4 那段只检查了 web/node_modules，对 **mindcraft/node_modules 零预检**。
    # 缺依赖时的实际行为：`node main.js` 立刻因 ERR_MODULE_NOT_FOUND 死掉，
    # 而脚本还傻等 `Wait-Port 8080` **空耗 90 秒**再 exit 1，日志只会说"mindserver 没起来"，
    # 把人往"端口冲突/服务异常"方向带 —— 真正原因是"依赖没装"。
    # 现在：先探；缺了就按与 start.bat 一致的策略兜底（有 lock 走 npm ci，无 lock 明确告警不硬装）。
    $mcDir = Join-Path $root 'mindcraft'
    $mcModules = Join-Path $mcDir 'node_modules'
    if (-not (Test-Path $mcModules)) {
        Write-Warn2 '[预检] mindcraft\node_modules 不存在 —— mindserver 起不来（否则会空等 90 秒后失败）。'
        $mcLock = Join-Path $mcDir 'package-lock.json'
        if (Test-Path $mcLock) {
            # ★ R7 第 5 项：npm CLI 不再由 node 的父目录硬拼出来（那建立在"node 一定是
            #   D:\Node\node.exe"之上）。Get-NpmCliPath 先找 node 兄弟目录的
            #   node_modules\npm\bin\npm-cli.js，再找 PATH 里的 npm 并顺着 .cmd 壳找到它旁边
            #   的 npm-cli.js —— 面板是用 `& <node> <npm-cli.js> ci` 调的，.cmd 壳 node 执行不了。
            $npmCli = Get-NpmCliPath -NodeExe $node
            if (-not $npmCli) {
                Write-Bad "[错误] 找不到 npm CLI：$npmCli"
                Write-Bad ('        node：' + $node)
                Write-Bad ('        MC_NODE_EXE：' + $(if ($env:MC_NODE_EXE) { $env:MC_NODE_EXE } else { '未设置' }))
                Write-Bad '        修法：装 Node 22+ 时勾选 npm（自带）；或把 MC_NODE_EXE 指向带 npm 的 node.exe。'
                Write-Bad '        请到 mindcraft 目录手动执行：npm ci（不要加 --ignore-scripts，会静默丢掉 patches/）'
                Wait-EnterIfInteractive
                exit 1
            }
            Write-Ok '检测到 package-lock.json，正在 npm ci（严格按 lock，可能需要几分钟）...'
            Push-Location $mcDir
            try { & $node $npmCli ci 2>&1 | Out-Null; $ciCode = $LASTEXITCODE }
            catch { $ciCode = 1 }
            finally { Pop-Location }
            if ($ciCode -ne 0) {
                Write-Bad '[错误] npm ci 失败。请到 mindcraft 目录手动执行：npm ci'
                Write-Bad '        然后重跑本脚本。不要用 --ignore-scripts，它会静默丢掉 patches/。'
                Wait-EnterIfInteractive
                exit 1
            }
            Write-Ok 'npm ci 完成'
        } else {
            Write-Bad '[错误] mindcraft\node_modules 缺失，且没有 package-lock.json，无法按 lock 严格安装。'
            Write-Bad '        请到 mindcraft 目录手动执行 npm install，并确认 patches/ 已套用后再重跑。'
            Wait-EnterIfInteractive
            exit 1
        }
    }
    Write-SpawnContext '将启动 mindserver（node main.js）' $mcDir
    if ($dryRun) {
        Write-Ok '[DRYRUN] 本应启动（已短路，不会 spawn）'
        Write-DryRun ('Start-Process -FilePath "' + $node + '" -ArgumentList "main.js" -WorkingDirectory "' + $mcDir + '" -RedirectStandardOutput "' + $mcOut + '" -WindowStyle Hidden')
        Write-DryRun ('端口：8080（面板 /console）')
    } else {
    Write-Ok '正在启动'
    Start-Process -FilePath $node -ArgumentList 'main.js' `
        -WorkingDirectory $mcDir `
        -RedirectStandardOutput $mcOut `
        -RedirectStandardError (Join-Path $logDir 'mindcraft-console.err.log') `
        -WindowStyle Hidden | Out-Null
    if (-not (Wait-Port 8080 90 'mindserver')) { exit 1 }
    }
}

# ---------- 3) 等 bot 进游戏 ----------
Write-Step '3/4' '等她进游戏'
if ($dryRun) {
    Write-DryRun '本应等待 bot 进游戏（Wait-BotSpawned 120s，已跳过）'
} elseif (-not (Wait-BotSpawned -Seconds 120 -LogFile $mcOut)) {
    # ★ R6 #44-②（2026-11-11）：这里以前**永远不会**进来（超时也 return $true）。
    #   现在超时/失败都会到这里，并且必须把"服务已在跑、别重复启动"讲清楚。
    Show-Tail $mcOut 20
    Write-Host ''
    Write-Bad '[错误] 启动未确认：节点已起，但 bot 没进游戏（脚本不把这种情况算成功）。'
    Write-Bad '        排查顺序：① logs\mindcraft-console.log 里的报错 ② keys.json 是否有可用 API key'
    Write-Bad '                  ③ 服务器是否真的加载完（logs\server-console.log 有 Done 吗）'
    Write-Host '  [重要] Minecraft 服务端与 Mindserver 已在后台运行（本脚本已启动它们）。' -ForegroundColor Yellow
    Write-Host '         不要重复双击本脚本（会撞端口）。要停止请双击 停止面板.bat。' -ForegroundColor Yellow
    Wait-EnterIfInteractive
    exit 1
}

# ★ t34：演练到这里收尾。后面的 token 逻辑依赖 mindserver 真的写出 token 文件，
#   演练没起服必然取不到 token —— 若继续往下走只会以 exit 1 结束，那就失去演练意义了。
if ($dryRun) {
    Write-Step '4/4' '打开面板（演练：不打开浏览器）'
    Write-DryRun ('Start-Process ' + $panel + '?token=<运行时从 mindcraft\.mindserver-token 读取>')
    Write-Host ''
    Write-Host '------------------------------------------------------------' -ForegroundColor DarkGray
    Write-Host '  [DRYRUN] 演练完成：前置检查全部通过，未启动任何进程、未打开浏览器。' -ForegroundColor Green
    Write-Host '  生产启动请去掉 -DryRun（并确保没有设 MC_PANEL_NO_SPAWN=1）。' -ForegroundColor DarkGray
    Write-Host '------------------------------------------------------------' -ForegroundColor DarkGray
    exit 0
}

# ---------- 4) 打开面板 ----------
# F-SEC-205（2026-11-06）：token 不再打印进日志，改从 mindcraft/.mindserver-token 读。
# 顺带修一个既有缺口：原来打开的是干净的 /console（无 ?token=），socket 握手会被
# io.use(makeHandshakeGate) 拒掉 ⇒ 面板连不上。现在带上 token，浏览器会拿到 HttpOnly cookie。
# ★ F-WEB-201 P0（复核席实测发现的确定白屏路径，captain 补修）：
#   HTTP 层现在也要 token。若这里拿不到 token 却照样打开裸 /console，
#   浏览器只会显示一行 "unauthorized…" 纯文本 —— 看起来像服务器坏了，比打不开更糟。
#   另：token 文件由 mindserver 启动时写出，与这里是时序竞争，必须重试。
$tokenFile = Join-Path $root 'mindcraft/.mindserver-token'
$tok = $null
for ($i = 0; $i -lt 20 -and -not $tok; $i++) {
    if (Test-Path $tokenFile) {
        # ★ t20：EAP=Stop 之后，Test-Path → Get-Content 之间文件被重建/占用会抛终止错误。
        #   这是**重试循环**：单次读不到就该重试，不能把整个启动流程打断。
        $raw = $null
        try { $raw = (Get-Content $tokenFile -Raw -ErrorAction Stop) } catch { $raw = $null }
        # writeFileSync 不是原子的，可能读到半截 —— 用定长做硬判据
        # （crypto.randomUUID() 恒为 36 字符，零成本的决定性判断）
        if ($raw) { $t = $raw.Trim(); if ($t.Length -eq 36) { $tok = $t } }
    }
    if (-not $tok) { Start-Sleep -Milliseconds 500 }
}
# ★ OPS-07：token 是**每次启动重建**的运行时产物 —— mindserver 用 writeFileSync 重新写它，
#   新文件按父目录 ACE 继承（mindcraft\ 对 Authenticated Users 是只读可遍历，而"只读"就足够
#   读走 token 并接管控制台）。也就是说 harden 脚本的加固对它是**时点快照**。
#   所以拿到 token 后立刻把它的 DACL 收到与 harden 脚本一致的三条：
#     当前账户 / SYSTEM / Administrators（FullControl）。
#   失败不阻断启动（token 已读到、面板马上要用），但必须说出来 —— 静默失败 = 以为收紧了其实没有。
if ($tok) {
    $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    try {
        & icacls $tokenFile /inheritance:r | Out-Null
        & icacls $tokenFile /grant:r ($me + ':F') 'NT AUTHORITY\SYSTEM:F' 'BUILTIN\Administrators:F' | Out-Null
        if ($LASTEXITCODE -eq 0) {
            Write-Ok '握手 token 的 DACL 已收紧（新生成的 token 不再继承目录 ACE）'
        } else {
            Write-Warn2 ('[注意] 收紧 token 的 DACL 失败（icacls 退出码 ' + $LASTEXITCODE + '）—— token 可能仍对本机其他账户可读')
            Write-Warn2 '        修法：跑一次 scripts\harden-credentials-acl.ps1 -Apply，之后本脚本每次启动都会重收紧一次。'
        }
    } catch {
        Write-Warn2 ('[注意] 收紧 token 的 DACL 失败：' + $_.Exception.Message)
    }
}
if (-not $tok) {
    Write-Host ''
    Write-Host '  [错误] 拿不到握手 token，因此**没有**打开面板（打开也只会看到 unauthorized）。' -ForegroundColor Red
    Write-Host "         期望位置：$tokenFile" -ForegroundColor Yellow
    Write-Host '         常见原因：mindserver 未能写出该文件（权限或工作目录不对），或它还没起来。' -ForegroundColor Yellow
    Write-Host '         排查：看日志里有没有「写 .mindserver-token 失败」（F-RT-002 起该开关在重定向下会被忽略）。' -ForegroundColor Yellow
    Write-Host ''
    # ★ 复核席指出的必改项：token 块在脚本最后，此时 java 与 node 都已 Start-Process 起来。
    #   Start-Process 起的是独立进程，父脚本 exit 带不走它们 ⇒ 用户看到红字会**再双击一次**，
    #   第二次 java 撞 25565、第二次 node 撞 8080 ⇒ 双开。必须明确告知"服务已在跑、别重复启动"。
    Write-Host '  [重要] Minecraft 服务端与 Mindserver 已在后台运行（本脚本已启动它们）。' -ForegroundColor Yellow
    Write-Host '         不要重复双击本脚本（会撞端口）。要停止请双击 停止面板.bat（RCON 优雅关服，不会损坏存档）。' -ForegroundColor Yellow
    Wait-EnterIfInteractive
    exit 1
}
# ★ OPS-001（2026-11-06 深度检查）：这里原来用的是不带花括号的 $panel 紧跟 ?token。
#   PowerShell 把 `?` 当成变量名的一部分 ⇒ 整段展开成 `=DUMMY_ONLY`（实测），
#   于是浏览器打开的是一个相对地址，进不了控制台 —— 服务其实已经起来了，
#   用户只看到"打不开面板"。改成 ${panel} 显式划定变量边界。
$panelUrl = "${panel}?token=$tok"
Write-Step '4/4' "打开面板"
if ($dryRun) { Write-DryRun ('将打开浏览器：' + $panelUrl) } else { Start-Process $panelUrl | Out-Null }

Write-Host ''
Write-Host '------------------------------------------------------------' -ForegroundColor DarkGray
Write-Host '  已启动完成。' -ForegroundColor White
Write-Host ''
Write-Host '  · 停止：双击 停止面板.bat（RCON 优雅关服，不会损坏存档）'
Write-Host "  · 日志：$logDir"
Write-Host '------------------------------------------------------------' -ForegroundColor DarkGray
Write-Host ''
Wait-EnterIfInteractive '按回车关闭这个窗口（不影响后台运行）'

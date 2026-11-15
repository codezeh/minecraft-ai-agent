# Minecraft AI 陪玩面板 —— 停止 / 优雅关服
# ★ R8 #12：-DryRun 只做"只读自检"：解析 Node（同一份判据）、检查 stop-all.mjs 是否存在、
#   打印判据来源后退出 0 —— 不连服务端、不读键盘、不做自动备份。
#   加它的原因：本脚本原来以 Read-Host 结束，非交互环境下无法"真跑一次"来验证工具链。
param([switch]$DryRun)
# ★ OPS-19（2026-11-15）：`Continue` → `Stop`。
#   以前这里是 **Continue**：`scripts/lib/*.ps1` **全部不设** $ErrorActionPreference（dot-source，
#   随调用方），于是 lib 里任何非终止错误都被吞掉继续执行 —— "停止面板说完成了、其实没停"
#   正是 OPS-002 当年那个洞。全仓其它主脚本都是 Stop，stop-panel 是唯一例外。
#   需要容错的点改成**显式** -ErrorAction SilentlyContinue / try-catch（下面逐处标注）。
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

# ★ OPS-19：交互式确认只有这一个实现。
#   Read-Host 在非交互环境（计划任务、CI、把 .bat 挂到别的调度器、stdin 被重定向）会**永久阻塞**，
#   让"停止面板"挂死在一个没人看的窗口上 —— 卡死比报错难查得多。
#   判据三条：DryRun 不问；stdin 被重定向不问；不是交互会话不问。
function Wait-EnterIfInteractive {
    param([string]$Prompt = '按回车关闭')
    if ($DryRun) { return }
    try {
        if ([Console]::IsInputRedirected) { return }
        if (-not [Environment]::UserInteractive) { return }
    } catch { return }
    try { Read-Host $Prompt | Out-Null } catch { }
}

$root = Split-Path -Parent $PSScriptRoot
# ★ R8 #12（2026-11-14）：这里原来把**一个开发机的绝对 node 路径**写死在仓库里（换机必挂）。
#   启动端（scripts/start-panel.ps1）上一轮已经改成用 scripts/lib/node_toolchain.ps1 解析
#   （MC_NODE_EXE → PATH → .tools，且真的跑 node --version 校验 major>=22）。
#   停止端如果各写一份，就会出现"启动用 A、停止用 B"的两套判据 —— 换机时一半能跑一半不能。
#   所以这里**复用同一个库**，本脚本不再出现任何硬编码路径。
$node = $null
$script = Join-Path $root 'web\scripts\stop-all.mjs'

# ★ P2-7：进程判据只有一份（scripts/lib/server_proc.ps1），别在本脚本里另写匹配规则。
$procLib = Join-Path $PSScriptRoot 'lib/server_proc.ps1'
if (-not (Test-Path -LiteralPath $procLib)) { Write-Host "[错误] 缺少进程判据库：$procLib" -ForegroundColor Red; Wait-EnterIfInteractive; exit 1 }
. $procLib

# ★ R8 #12：Node 判据只有一份（scripts/lib/node_toolchain.ps1），与 start-panel.ps1 完全同一份。
$nodeLib = Join-Path $PSScriptRoot 'lib/node_toolchain.ps1'
if (-not (Test-Path -LiteralPath $nodeLib)) { Write-Host "[错误] 缺少 Node 判据库：$nodeLib" -ForegroundColor Red; Wait-EnterIfInteractive; exit 1 }
. $nodeLib

Write-Host '============================================================' -ForegroundColor DarkCyan
Write-Host '    停止面板 / 优雅关服' -ForegroundColor White
Write-Host '============================================================' -ForegroundColor DarkCyan
Write-Host ''

# ★ R8 #12：解析顺序与版本门禁全在 lib 里（与 start-panel.ps1 同一份判据）：
#   MC_NODE_EXE → PATH 上的 node → <仓库>\.tools\node*\node.exe → <仓库>\.tools\node.exe，
#   并且真的执行一次 `node --version`（major >= 22）。
$nodeState = Resolve-NodeExe -Root $root -Override $env:MC_NODE_EXE -MinMajor 22
if (-not $nodeState.Ok) {
    Write-Host '[错误] 找不到可用的 Node（mindcraft/ 要求 major >= 22）' -ForegroundColor Red
    Write-Host ('        原因：' + $nodeState.Reason) -ForegroundColor Red
    Write-Host ('        MC_NODE_EXE 当前值：' + $(if ($env:MC_NODE_EXE) { $env:MC_NODE_EXE } else { '未设置' })) -ForegroundColor Red
    Write-Host '        修法：装 Node.js 22+ 并加入 PATH；或解压到 <仓库>\.tools\node-<版本>\ ；' -ForegroundColor Yellow
    Write-Host '              或设环境变量 MC_NODE_EXE 指向 node.exe 后重开本窗口。' -ForegroundColor Yellow
    Write-Host '        （停止端与启动端用的是同一份判据：scripts\lib\node_toolchain.ps1）' -ForegroundColor DarkGray
    if (-not $DryRun) { Wait-EnterIfInteractive }
    exit 1
}
$node = $nodeState.Path
Write-Host ('node：' + $nodeState.Path + '   版本=' + $nodeState.Version + '   来源=' + $nodeState.Source) -ForegroundColor DarkGray

# ★ OPS-19：这两处原来直接 `Read-Host`（无 DryRun 保护、非交互环境直接挂死）—— 统一走 Wait-EnterIfInteractive。
if (-not (Test-Path $script)) { Write-Host "[错误] 找不到 $script" -ForegroundColor Red; Wait-EnterIfInteractive; exit 1 }

# ★ R8 #12：只读自检分支（不连服务端、不做自动备份、不读键盘）
#   用途：换机排障与回归测试 —— "停止端到底会用哪个 node、判据从哪来"必须能一条命令问出来。
if ($DryRun) {
    Write-Host ''
    Write-Host '[只读自检] -DryRun：不连服务端、不做自动备份、不改任何文件' -ForegroundColor Cyan
    Write-Host ('  node        = ' + $nodeState.Path)
    Write-Host ('  node 版本   = ' + $nodeState.Version + '（来源=' + $nodeState.Source + '）')
    Write-Host ('  stop-all.mjs= ' + $script)
    Write-Host ('  判据库      = ' + $nodeLib + '（与 scripts\start-panel.ps1 同一份）')
    Write-Host ('  MC_NODE_EXE = ' + $(if ($env:MC_NODE_EXE) { $env:MC_NODE_EXE } else { '未设置' }))
    exit 0
}

# F-WEB-205：stop-all.mjs 要读 mindcraft/.mindserver-token，而该文件写在 mindserver 的 **cwd** 下
# ⇒ 必须切到 mindcraft 再跑。以前没有 pushd，脚本永远拿不到 token（只能靠人从日志里手抄）。
# ★ OPS-19：EAP 现在是 Stop，所以这里要**显式**兜住"目录不存在/启动失败"，否则会以一个裸异常结束
#   （用户看不到"关服没成功、别强关窗口"这段唯一有用的提示）。
$mindDir = Join-Path $root 'mindcraft'
if (-not (Test-Path -LiteralPath $mindDir)) {
    Write-Host "[错误] 找不到 $mindDir" -ForegroundColor Red
    Write-Host '        服务器仍在运行，请不要直接关窗口（会丢未刷盘的存档）。' -ForegroundColor Yellow
    Wait-EnterIfInteractive
    exit 1
}
$stopCode = $null
Push-Location $mindDir
try {
    & $node $script
    $stopCode = $LASTEXITCODE
} catch {
    # 启动 stop-all.mjs 本身失败也算"没停成"，绝不能让它看起来像成功
    Write-Host ("[错误] 运行 stop-all.mjs 失败：" + $_.Exception.Message) -ForegroundColor Red
    $stopCode = 1
} finally {
    Pop-Location
}
if ($stopCode -eq 2) {
    Write-Host ''
    Write-Host '[未完成] 拿不到握手 token。服务器仍在运行，请不要直接关窗口（会丢未刷盘的存档）。' -ForegroundColor Yellow
    Write-Host '         token 位置：mindcraft\.mindserver-token' -ForegroundColor Yellow
}
if ($stopCode -eq 3) {
    Write-Host ''
    Write-Host '[未完成] 握手被拒（token 已过期）。服务器仍在运行，请重跑本脚本而不是强关。' -ForegroundColor Yellow
}
# ★ OPS-002（2026-11-06 深度检查）：关服失败现在是**独立退出码 4**。
#   过去这种情况也走到"完成"，用户以为停了，其实 Minecraft 还在后台跑 —— 接着强关窗口就丢存档。
if ($stopCode -eq 4) {
    Write-Host ''
    Write-Host '[未完成] 关服没有成功（RCON 没配好 / 认证失败 / 服务器没退出）。' -ForegroundColor Red
    Write-Host '        管理端**仍在运行**，Minecraft 可能也还在运行 —— 别强关窗口（会丢未刷盘的存档）。' -ForegroundColor Red
    Write-Host '        修好 server.properties 的 enable-rcon / rcon.password 后，重跑本脚本。' -ForegroundColor Yellow
}
if ($stopCode -ne 0 -and $stopCode -ne 2 -and $stopCode -ne 3 -and $stopCode -ne 4) {
    Write-Host ''
    Write-Host "[未完成] stop-all.mjs 以退出码 $stopCode 结束，详见上面的输出。" -ForegroundColor Yellow
}

Write-Host ''
Write-Host '说明：' -ForegroundColor DarkGray
Write-Host '  · Minecraft 走 RCON stop，会自己刷盘关闭（不是强杀）'
Write-Host '  · 若 "MC Server" / "Mindcraft" 窗口还在，直接关掉即可'
Write-Host ''

# ════════════════════════════════════════════════════════════════════
# 停服后自动备份（用户拍板⑥：默认开启，可在 config/backup.json 关掉）
#
# 只有在**确认 java 已经退出**之后才备份 —— 冷备要求服务端已停
# （运行期 session.lock 与 region/*.mca 被独占，热备物理上不可能，t7 已实测）。
# 备份失败**绝不能**影响停服流程：这里全部 try/catch 兜住，停服优先。
# ════════════════════════════════════════════════════════════════════
if ($stopCode -eq 0) {
    Write-Host '自动备份：' -ForegroundColor Cyan
    try {
        $waitSec = 60
        $deadline = (Get-Date).AddSeconds($waitSec)
        # P2-7：只等**本项目** server.jar 的进程 —— 别人的 MC / 普通 java 不该挡住备份。
        $javaLeft = @(Get-OwnServerJava -ProjectRoot $root)
        while ($javaLeft.Count -gt 0 -and (Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 500
            $javaLeft = @(Get-OwnServerJava -ProjectRoot $root)
        }
        if ($javaLeft.Count -gt 0) {
            Write-Host '  · 仍有本项目的服务端进程未退出（等 60s）→ 跳过自动备份（不冒险热备）' -ForegroundColor Yellow
            try {
                . (Join-Path $PSScriptRoot 'lib/backup_config.ps1')
                Write-BackupAutoLog -Root $root -Level 'SKIP' -Message ("停服后备份跳过：{0} 个本项目服务端进程在 60s 内未退出" -f $javaLeft.Count)
            } catch { }
        } else {
            . (Join-Path $PSScriptRoot 'lib/backup_config.ps1')
            $null = Invoke-BackupOnServerStop -Root $root
        }
    } catch {
        Write-Host "  · 自动备份环节异常（已忽略，停服不受影响）：$($_.Exception.Message)" -ForegroundColor Yellow
    }
    Write-Host ''
} else {
    Write-Host '自动备份：跳过（本次没有成功停服，不做备份）' -ForegroundColor DarkGray
    Write-Host ''
}

Wait-EnterIfInteractive '按回车关闭'

# ★ t20 A：把停止结果码透传给**进程退出码**。以前本脚本以 Read-Host 结束，
#   PowerShell 进程恒返回 0（t12 实测：屏幕上写着“[ERROR] 拿不到握手 token”“[ERROR] 关服没有成功”，
#   但停止面板.bat / 计划任务 / 快捷方式看到的都是“成功”）。
#   stop-all.mjs 码义：0=已停或本来就没跑，2=拿不到 token，3=握手被拒，4=关服没成功。
if ($null -eq $stopCode) { exit 1 }   # stop-all 根本没跑成（异常路径）也不能当成功
exit $stopCode

# ============================================================================
# repo_paths.ps1 —— 仓库目录布局的**唯一真源**
#
# 为什么要有这个文件（2026-11-16 根目录整理）：
#   整理前，`server/` `bots/` `backups/` `logs/` `server-test/` `tmp/` 全部平铺在仓库根，
#   而它们的路径被**15 个脚本、38 处**硬编码（`Join-Path $root 'server'`、
#   `'../server/world'`、`'./bots'` 之类）。那种状态下：
#     · 想调整目录结构 = 散弹式改 38 处，漏一处就是运行期才炸；
#     · 想支持"数据放到别的盘"（存档动辄 700MB+）= 没有挂载点。
#
#   所以先立这一个文件：**所有脚本都从这里取路径，谁也不许自己拼**。
#   搬目录时只改本文件的默认值；换机器/换盘时用环境变量覆盖，不改代码。
#
# 用法（脚本里）：
#     . (Join-Path $PSScriptRoot 'lib/repo_paths.ps1')      # scripts/ 下的脚本
#     $data = Get-RepoPath 'data'                            # => <repo>/data
#     $world = Get-RepoPath 'serverWorld'                    # => <repo>/data/server/world
#
# 覆盖（不改代码，优先级从高到低）：
#     1. 参数 -Root（调用方显式传入，用于夹具/演练）
#     2. 环境变量 MINDCRAFT_DATA_ROOT（只想把数据挪到大盘时用这个）
#     3. 本文件默认值
#
# ★ 本文件**只做路径解析，不做 I/O**。不 Test-Path、不建目录、不抛异常。
#   想校验存在性请在调用点显式写，否则夹具测试会被隐式的存在性检查绊住。
# ============================================================================

Set-StrictMode -Version Latest

# 逻辑名 → 相对仓库根的子路径（**唯一布局定义**）
# 说明：加新条目就加在这里；不要在别处再写一份 'server' 字面量。
$script:RepoLayout = [ordered]@{
    # 代码
    mindcraft   = 'mindcraft'      # 独立 git 子仓
    web         = 'web'
    scripts     = 'scripts'
    docs        = 'docs'
    config      = 'config'

    # 运行时数据（**不进库**，见 .gitignore）
    data        = 'data'           # 数据根，下面几项都挂在它底下
    server      = 'data/server'    # Minecraft 服务端运行目录（jar/config/world/logs）
    serverWorld = 'data/server/world'  # ★ 唯一存档；compose 挂载点
    # ★ P0（2026-11-20）：三维度存档**各自是布局里的一项**。以前只有 serverWorld 一项，
    #   于是想解析下界/末地的脚本只能自己拼 "server/world_nether" —— 11-16 目录整理把
    #   server/ 搬到 data/server/ 之后，那种拼法指向不存在的目录，备份"成功"却不含任何世界。
    serverWorldNether = 'data/server/world_nether'  # 下界维度存档
    serverWorldEnd = 'data/server/world_the_end'    # 末地维度存档
    # ★ bot 状态 + 任务板 sqlite 的真源是 `mindcraft/bots`（**不在** data/ 下）。
    #   依据：board_paths.ps1 与 backup-world.ps1:829 都写「mindcraft/bots 是唯一真相目录」。
    #   根目录曾另有旧的 bots/（2026-11-08 起未再更新、38 个文件），属旧布局遗留，不是这份数据。
    bots        = 'mindcraft/bots'
    backups     = 'data/backups'   # 备份产物
    logs        = 'data/logs'      # 仓库级日志（backup-auto.log 等）
    serverTest  = 'data/server-test'   # e2e 只读复用（junction 指向）
    tmp         = 'data/tmp'       # 各类临时/演练/烟测目录
}

# 相对 compose 文件（mindcraft/docker-compose.yml）视角的挂载源。
# 这是唯一需要"从 mindcraft/ 往上看"的地方，单独列出以免有人手写 ../..
$script:ComposeMounts = [ordered]@{
    serverWorld = '../data/server/world'
    bots        = './bots'          # 相对 mindcraft/（它自己就在 mindcraft 下）
}

function Get-RepoRoot {
    <#
    .SYNOPSIS
      仓库根目录。优先环境变量 MINDCRAFT_REPO_ROOT，否则由本文件位置推出
      （本文件在 <repo>/scripts/lib/ 下，往上两层即根）。
    #>
    param([string]$Root)
    if ($Root) { return (Resolve-Path -LiteralPath $Root).Path }
    if ($env:MINDCRAFT_REPO_ROOT) { return (Resolve-Path -LiteralPath $env:MINDCRAFT_REPO_ROOT).Path }
    return (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
}

function Get-RepoPath {
    <#
    .SYNOPSIS
      按逻辑名取绝对路径（**不检查存在性**）。
    .PARAMETER Name
      RepoLayout 里的键，如 'server'、'serverWorld'、'bots'、'backups'、'logs'、'tmp'。
    .PARAMETER Root
      仓库根覆盖（夹具/演练用）。
    .PARAMETER DataRoot
      数据根覆盖。默认取 $env:MINDCRAFT_DATA_ROOT，再退回落 RepoLayout.data。
    #>
    param(
        [Parameter(Mandatory)][string]$Name,
        [string]$Root,
        [string]$DataRoot
    )
    if (-not $script:RepoLayout.Contains($Name)) {
        $known = ($script:RepoLayout.Keys -join ', ')
        throw "Get-RepoPath: 未知路径名 '$Name'。已知：$known"
    }
    $repo = Get-RepoRoot -Root $Root
    $rel  = $script:RepoLayout[$Name]

    # 数据类路径允许整体挪走（存档/备份可能放别的盘）
    $isDataPath = $rel -eq 'data' -or $rel.StartsWith('data/')
    if ($isDataPath) {
        $dr = $DataRoot
        if (-not $dr -and $env:MINDCRAFT_DATA_ROOT) { $dr = $env:MINDCRAFT_DATA_ROOT }
        if ($dr) {
            $drAbs = if ([System.IO.Path]::IsPathRooted($dr)) { $dr } else { Join-Path $repo $dr }
            $sub = if ($rel -eq 'data') { '' } else { $rel.Substring('data/'.Length) }
            if (-not $sub) {
                $rp = Resolve-Path -LiteralPath $drAbs -ErrorAction SilentlyContinue
                if ($rp) { return $rp.Path } else { return $drAbs }
            }
            return (Join-Path $drAbs $sub)
        }
    }
    return (Join-Path $repo $rel)
}

function Get-ComposeMountPath {
    <#
    .SYNOPSIS
      compose 文件里该写的挂载源（相对 mindcraft/）。目前只有两个：存档与 bots。
      搬迁目录时改 RepoLayout 即可，本函数会自动跟着走 —— 但**必须复核**
      docker-compose.yml 里的字面量（它不能 import PowerShell，只能保持同步）。
    #>
    param([Parameter(Mandatory)][ValidateSet('serverWorld', 'bots')][string]$Name)
    return $script:ComposeMounts[$Name]
}

function Get-RepoLayoutTable {
    <# 诊断用：返回整张布局表（键 → 相对路径），供 --print-paths 之类使用。 #>
    return $script:RepoLayout.GetEnumerator() | ForEach-Object {
        [pscustomobject]@{ Name = $_.Key; Relative = $_.Value; Absolute = (Get-RepoPath $_.Key) }
    }
}

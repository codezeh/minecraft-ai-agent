<#
.SYNOPSIS
    任务板（board.sqlite）路径解析 —— **唯一实现**（备份 / 校验 / 恢复演练 / 停服链共用）。

.DESCRIPTION
    为什么有这份文件（R8 #6 / #7）：
      运行时（mindcraft/src/mindcraft/world_store.js）已经支持"一个存档一套板库"：
        板库   = `bots/_worlds/<world_id>/_board/board.sqlite`
        world_id = **世界目录里的 sidecar `world-id.json`** 决定
                   （`readWorldIdOf` / `currentWorldDir`，当前世界优先）
      但备份脚本只接受"磁盘上恰好一个板库"，多一个就 throw ⇒ 用户保留第二个存档后
      **每次备份都失败**，报错还让用户"显式指定"，可脚本根本没有那个参数（R8 #6）。
      校验脚本则硬编码旧路径 `bots/_board/board.sqlite` ⇒ 新备份被判成坏包
      （真实备份 136 通过 / 1 失败，唯一失败就是这条，R8 #7）。

    ★ 本文件把"板库怎么找"收成一份判据，且**照抄运行时的顺序**（当前世界优先）：
        ① 当前世界 sidecar 解出的 `_worlds/<id>/_board/board.sqlite`
        ② 磁盘上唯一一个 `_worlds/*/_board/board.sqlite`
        ③ 旧位置 `bots/_board/board.sqlite`
        ④ 多份且解不出当前世界 ⇒ **不是错误**：回报全部候选（Boards），由调用方决定
           "全部备份"（backup 的默认行为）。绝不在这里 throw，也绝不猜"取第一个"。
      恢复/校验侧再用 Select-BoardForRestore：manifest 明确记录的路径 → sidecar 当前世界
      → 唯一候选；都不成立就如实说不唯一（不静默挑一个）。

    ★ 只读纪律（重要）：本文件**不创建目录、不写 sidecar、不迁移**。
      备份在"停服后"跑，任何写动作都可能改到用户数据；运行时那个 `worldIdOf` 会
      **生成** sidecar，所以这里只实现它的只读语义（等价于 `readWorldIdOf`）。

    用法：
        . (Join-Path $PSScriptRoot 'lib/board_paths.ps1')
        $sel = Resolve-BoardSelection -BotsDir (Join-Path $root 'mindcraft/bots') -Root $root
        if (-not $sel.Ok) { throw $sel.Reason }        # 一个板都没有才是错误
        foreach ($b in $sel.Boards) { ... }            # 默认：全部世界的板都备份
        $cur = $sel.Current                            # 可 $null：解不出当前世界
#>

# world_id 的合法形状（与 world_store.js 的 WORLD_ID_RE 一致：同时挡掉 ../ 这类穿越）
$script:WorldIdRe = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'

function Get-CurrentWorldDirPath {
    <#
    .SYNOPSIS
        当前生效世界目录：`MC_WORLD_DIR` 优先，否则 `<MC_SERVER_DIR>/world`，默认 `<Root>/server/world`。
        与 world_store.js `currentWorldDir()` 同口径（同样认这两个环境变量）。
    #>
    param([Parameter(Mandatory)][string]$Root)

    $override = [string]$env:MC_WORLD_DIR
    if (-not [string]::IsNullOrWhiteSpace($override)) {
        return [System.IO.Path]::GetFullPath($override.Trim())
    }
    $serverOverride = [string]$env:MC_SERVER_DIR
    if (-not [string]::IsNullOrWhiteSpace($serverOverride)) {
        $serverDir = [System.IO.Path]::GetFullPath($serverOverride.Trim())
    } else {
        $serverDir = Join-Path $Root 'data/server'
    }
    return (Join-Path $serverDir 'world')
}

function Read-WorldIdSidecar {
    <#
    .SYNOPSIS
        只读读取世界目录的 `world-id.json`（**绝不生成**；生成是运行时的职责）。

    .OUTPUTS
        hashtable: Ok / WorldId / File / Reason / Detail
        Reason ∈ no-world-dir / sidecar-missing / sidecar-unreadable / sidecar-corrupt /
                 sidecar-invalid-id / sidecar-ok
    #>
    param([string]$WorldDir)

    if ([string]::IsNullOrWhiteSpace($WorldDir)) {
        return @{ Ok = $false; WorldId = $null; File = $null; Reason = 'no-world-dir'; Detail = '没有世界目录' }
    }
    $file = Join-Path $WorldDir 'world-id.json'
    if (-not (Test-Path -LiteralPath $file)) {
        return @{ Ok = $false; WorldId = $null; File = $file; Reason = 'sidecar-missing'; Detail = '世界目录里没有 world-id.json（还没开过存档）' }
    }
    try {
        $raw = Get-Content -LiteralPath $file -Raw -Encoding UTF8 -ErrorAction Stop
    } catch {
        return @{ Ok = $false; WorldId = $null; File = $file; Reason = 'sidecar-unreadable'; Detail = $_.Exception.Message }
    }
    try {
        $obj = $raw | ConvertFrom-Json -ErrorAction Stop
    } catch {
        return @{ Ok = $false; WorldId = $null; File = $file; Reason = 'sidecar-corrupt'; Detail = $_.Exception.Message }
    }
    $id = if ($null -ne $obj -and $null -ne $obj.id) { [string]$obj.id } else { '' }
    $id = $id.Trim()
    if ($id -notmatch $script:WorldIdRe) {
        return @{ Ok = $false; WorldId = $null; File = $file; Reason = 'sidecar-invalid-id'; Detail = $(if ($id) { $id } else { '(缺 id 字段)' }) }
    }
    return @{ Ok = $true; WorldId = $id; File = $file; Reason = 'sidecar-ok'; Detail = '' }
}

function Get-WorldBoards {
    <#
    .SYNOPSIS
        列出磁盘上**全部**任务板库（`_worlds/<id>/_board/` 的每个 + 旧位置 `_board/`）。

    .OUTPUTS
        object[]: Abs / Rel（相对 BotsDir，POSIX 风格，也是 manifest.databases 的键）/ WorldId / IsLegacy
    #>
    param([Parameter(Mandatory)][string]$BotsDir)

    $out = New-Object System.Collections.Generic.List[object]
    $worldsRoot = Join-Path $BotsDir '_worlds'
    if (Test-Path -LiteralPath $worldsRoot) {
        foreach ($d in @(Get-ChildItem -LiteralPath $worldsRoot -Directory -ErrorAction SilentlyContinue | Sort-Object Name)) {
            $abs = Join-Path $d.FullName '_board/board.sqlite'
            if (-not (Test-Path -LiteralPath $abs)) { continue }
            $rel = ($abs.Substring($BotsDir.Length).TrimStart('\', '/')) -replace '\\', '/'
            $out.Add([pscustomobject]@{ Abs = $abs; Rel = $rel; WorldId = $d.Name; IsLegacy = $false })
        }
    }
    $legacy = Join-Path $BotsDir '_board/board.sqlite'
    if (Test-Path -LiteralPath $legacy) {
        $out.Add([pscustomobject]@{ Abs = $legacy; Rel = '_board/board.sqlite'; WorldId = $null; IsLegacy = $true })
    }
    return $out.ToArray()
}

function Resolve-BoardSelection {
    <#
    .SYNOPSIS
        备份/校验用的板库选择：**全部**候选 + 哪一个是"当前世界"的那份。不 throw。

    .DESCRIPTION
        Ok=$false 只表示"一个板库都没有"（那种情况下备份确实会丢任务板，必须拒绝）。
        多份并存**不是**错误 —— 这正是 R8 #6 的修复点：多份是运行时的正常状态，
        备份的默认行为是全部备份。

    .OUTPUTS
        pscustomobject: Ok / Boards[] / Count / Current（可 $null）/ CurrentWorldId /
                        CurrentWorldDir / SidecarReason / Reason
    #>
    param(
        [Parameter(Mandatory)][string]$BotsDir,
        [string]$Root
    )

    $boards = @(Get-WorldBoards -BotsDir $BotsDir)
    $worldDir = $null
    $side = @{ Ok = $false; WorldId = $null; Reason = 'no-world-dir'; Detail = '没有给 Root' }
    if ($Root) {
        $worldDir = Get-CurrentWorldDirPath -Root $Root
        $side = Read-WorldIdSidecar -WorldDir $worldDir
    }

    $current = $null
    if ($side.Ok) {
        $hit = @($boards | Where-Object { -not $_.IsLegacy -and $_.WorldId -eq $side.WorldId })
        if ($hit.Count -eq 1) { $current = $hit[0] }
    }
    # 只有一个候选时它就是当前世界（与运行时 resolveExistingBoardDir 的退化顺序一致）
    if (-not $current -and $boards.Count -eq 1) { $current = $boards[0] }

    $reason = ''
    if ($boards.Count -eq 0) {
        $reason = ('找不到任务板库：既没有 _worlds/<id>/_board/board.sqlite，也没有 _board/board.sqlite（目录 {0}）' -f $BotsDir)
    } elseif ($boards.Count -gt 1) {
        # 多档并存是**正常状态**（不是错误）：说清楚"当前世界是哪一份、备份默认全部备份"，
        # 这样日志里能对账，也避免有人再把它读成"要不要显式指定"。
        $reason = ("{0} 个存档的板库并存（当前世界={1}）—— 备份默认**全部**备份，不在此处取舍" -f `
                $boards.Count, $(if ($current) { $current.WorldId } else { '解不出（sidecar ' + $side.Reason + '）' }))
    }

    return [pscustomobject]@{
        Ok             = ($boards.Count -gt 0)
        Boards         = $boards
        Count          = $boards.Count
        Current        = $current
        CurrentWorldId = $(if ($side.Ok) { $side.WorldId } else { $null })
        CurrentWorldDir = $worldDir
        SidecarReason  = $side.Reason
        SidecarFile    = $side.File
        Reason         = $reason
    }
}

function Select-BoardForRestore {
    <#
    .SYNOPSIS
        恢复/校验侧：从候选里选出**当前世界**那份板库（绝不静默挑第一个）。

    .DESCRIPTION
        顺序（与运行时"当前世界优先"一致）：
          ① manifest 明确记录的当前板库路径（`boardCurrent`，新备份才有）
          ② 当前世界 sidecar 解出的 world_id 对应的 `_worlds/<id>/_board/board.sqlite`
          ③ 只有一个候选时，就是它
        都不成立 ⇒ Ok=$false + 把候选列出来（调用方据此给可照做的错误信息）。

    .OUTPUTS
        pscustomobject: Ok / Board / Reason / Candidates[]
    #>
    param(
        [object[]]$Boards,
        [string]$CurrentWorldId,
        [string]$PreferredRel
    )

    $all = @($Boards)
    $rels = @($all | ForEach-Object { $_.Rel })

    if ($PreferredRel) {
        $hit = @($all | Where-Object { $_.Rel -eq $PreferredRel })
        if ($hit.Count -eq 1) {
            return [pscustomobject]@{ Ok = $true; Board = $hit[0]; Reason = ''; Candidates = $rels }
        }
    }
    if ($CurrentWorldId) {
        $hit = @($all | Where-Object { -not $_.IsLegacy -and $_.WorldId -eq $CurrentWorldId })
        if ($hit.Count -eq 1) {
            return [pscustomobject]@{ Ok = $true; Board = $hit[0]; Reason = ''; Candidates = $rels }
        }
    }
    if ($all.Count -eq 1) {
        return [pscustomobject]@{ Ok = $true; Board = $all[0]; Reason = ''; Candidates = $rels }
    }
    if ($all.Count -eq 0) {
        return [pscustomobject]@{ Ok = $false; Board = $null; Reason = '没有任何候选板库'; Candidates = $rels }
    }
    return [pscustomobject]@{
        Ok = $false; Board = $null; Candidates = $rels
        Reason = ('{0} 个板库并存且无法判定当前世界（当前世界 id={1}）；候选：{2}' -f $all.Count, $(if ($CurrentWorldId) { $CurrentWorldId } else { '未知' }), ($rels -join ', '))
    }
}

function Get-ManifestBoardKeys {
    <#
    .SYNOPSIS
        从 manifest 的 `databases`（包内完整路径 → 快照元数据）里挑出**所有**任务板库键。唯一实现。

    .DESCRIPTION
        为什么需要它（R8 #7）：
          校验脚本原来硬编码 `bots/_board/board.sqlite` 去 manifest 里找，而新备份记的是
          `bots/_worlds/<id>/_board/board.sqlite` ⇒ 真实备份 136 通过 / 1 失败，唯一失败就是这条。
        **manifest 是真相**：凡是 `*/board.sqlite` 都算任务板（旧位置 `bots/_board/board.sqlite`、
        新位置 `bots/_worlds/<id>/_board/board.sqlite`、将来别的形状都自动容纳）。

    .OUTPUTS
        string[]：manifest 里登记的任务板库键（可能是 0/1/多个）
    #>
    param($Databases)

    if ($null -eq $Databases) { return @() }
    $keys = @()
    if ($Databases -is [System.Collections.IDictionary]) {
        $keys = @($Databases.Keys)
    } else {
        $keys = @($Databases.PSObject.Properties | ForEach-Object { $_.Name })
    }
    return @($keys | Where-Object { $_ -like '*/board.sqlite' })
}

function Resolve-DrillBoard {
    <#
    .SYNOPSIS
        恢复演练侧：从 manifest + **解压出来的世界目录**决定该用哪一份板库。唯一实现。

    .DESCRIPTION
        为什么单独成一个函数（R8 #6）：
          备份可能带多个存档的板库（多存档并存是运行时正常状态），演练要选的必须是
          **这份备份自己的当前世界**那一份。判据与运行时一致：
            ① manifest 的 `boardCurrent`（新备份显式记录，最权威）
            ② 解压出来的 `<DrillRoot>/server/world/world-id.json`（备份里的世界是真相）
            ③ 唯一候选
          都没有（连 databases 记录都没有的老备份）⇒ 回退旧路径 `bots/_board/board.sqlite`。
          多档并存又解不出当前世界 ⇒ Ok=$false 并列出候选（**绝不静默挑第一个**）。

    .OUTPUTS
        pscustomobject: Ok / Rel / Meta / Candidates[] / Reason / UsedFallback / SidecarReason
    #>
    param(
        [Parameter(Mandatory)][string]$DrillRoot,
        $BotsEntry
    )

    $cands = @()
    $dbMap = $null
    if ($BotsEntry) { $dbMap = $BotsEntry.databases }
    # 键的判定与校验脚本同一份（Get-ManifestBoardKeys）：manifest 从 JSON 读出来是 PSCustomObject，
    # 测试/调用方也可能传 [ordered] 字典 —— 两种形状都要认，否则又是一处两套判据。
    foreach ($key in @(Get-ManifestBoardKeys -Databases $dbMap)) {
        $wid = $null
        if ($key -match '/_worlds/([^/]+)/_board/board\.sqlite$') { $wid = $Matches[1] }
        $meta = $null
        if ($dbMap -is [System.Collections.IDictionary]) { $meta = $dbMap[$key] }
        elseif ($dbMap) { $meta = $dbMap.PSObject.Properties[$key].Value }
        $cands += [pscustomobject]@{ Rel = $key; Abs = $key; WorldId = $wid; IsLegacy = (-not [bool]$wid); Meta = $meta }
    }
    $sidecar = Read-WorldIdSidecar -WorldDir (Join-Path (Join-Path $DrillRoot 'server') 'world')
    $preferred = $null
    if ($BotsEntry) {
        $p = $BotsEntry.PSObject.Properties['boardCurrent']
        if ($p -and $p.Value) { $preferred = [string]$p.Value }
    }

    $rel = $null
    $meta = $null
    $usedFallback = $false
    $reason = ''
    if ($cands.Count -gt 0) {
        $pick = Select-BoardForRestore -Boards $cands -CurrentWorldId $sidecar.WorldId -PreferredRel $preferred
        if ($pick.Ok) {
            $rel = $pick.Board.Rel
            $meta = $pick.Board.Meta
        } else {
            $reason = $pick.Reason
        }
    } else {
        # 老备份：manifest 里没有 databases 记录（R8 之前）⇒ 旧路径回退
        $rel = 'bots/_board/board.sqlite'
        $usedFallback = $true
    }

    return [pscustomobject]@{
        Ok           = [bool]$rel
        Rel          = $rel
        Meta         = $meta
        Candidates   = @($cands | ForEach-Object { $_.Rel })
        Reason       = $reason
        UsedFallback = $usedFallback
        SidecarReason = $sidecar.Reason
        SidecarWorldId = $sidecar.WorldId
    }
}

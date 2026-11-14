<#
.SYNOPSIS
    zip 包内路径契约 —— **唯一实现**（写入侧 backup-world.ps1 / 恢复侧 restore-drill.ps1 共用）。

.DESCRIPTION
    ★ 契约（2026-11-14，R8 #3 定稿）：**每个压缩包的条目都带一层"组件 Leaf"前缀**。

        条目名 = "<Leaf>/<rel>"
          Leaf = 包文件名去掉 .zip（= manifest 的 entries[].name 去掉 .zip = components[] 里的名字）
          rel  = 该组件内容的相对路径（含义见下表）

    | 包                | Leaf          | rel 相对谁                     | 恢复目标根 |
    |-------------------|---------------|--------------------------------|------------|
    | world*.zip        | 世界名        | 该世界目录（server/<世界名>）  | server/    |
    | bots.zip          | bots          | bots 目录（mindcraft/bots）    | drill 根   |
    | plugins.zip       | plugins       | server/plugins                 | server/    |
    | server-config.zip | server-config | **仓库根**（server/… config/…）| drill 根   |
    | logs.zip          | logs          | server/logs                    | server/    |

    ★ 剥离点有且只有一个：**恢复 server-config.zip 时，剥掉第一段 Leaf**。
      原因（R8 #3 的真实缺陷）：
        server-config.zip 的条目是 `server-config/server/server.properties`、`server-config/config/backup.json`
        —— rel 本身就以 `server/`、`config/` 开头。恢复时要把它落到 drill 根，
        所以必须剥掉 `server-config/` 这一段；剥完正好还原仓库布局：
            drill/server/server.properties   ← 条目 server-config/server/server.properties
            drill/config/backup.json         ← 条目 server-config/config/backup.json
        不剥（旧代码 `ExtractToDirectory($zip, $drillRoot)`）的后果：
            文件落到 drill/server-config/server/...，而脚本读的是 drill/server/server.properties
            —— 读到的是自己**预先生成的最小配置**，备份里的配置从未被使用。
            更糟的是 `Test-Path drill/server/server.properties` 仍然为真，
            于是"来源=备份"的断言是**假的**（R8 #3 报告里用来定性的正是这一点）。

      world / bots / plugins / logs **不剥**：它们的 rel 是相对各自装载根写的，
      剥掉 Leaf 反而会把文件放到装载根之下一层（错位）。

    旧包兼容（要求 3：两种布局都要能恢复，且**不许直接抛**）：
      · 新包（带 Leaf 前缀）：`server-config/server/server.properties`  → 剥前缀
      · 旧包（不带 Leaf 前缀）：`server/server.properties`               → 原样保留
      判别规则只有一条：**第一段恰好等于 Leaf 才剥，否则原样保留**。
      不做"按条目深度猜"之类的启发式 —— 那等于再造一套判据，迟早两套打架。
      连 `server/`、`config/` 都没有的更老布局不在兼容承诺内：它们会被原样解到目标根
      （不抛、不丢），并在演练里由断言 15 显式记为"落位不符合契约"，
      而不是静默通过。

    安全边界：条目名里的绝对路径（`/x`、`C:x`）与任何 `..` 段一律**跳过并记录**，
    绝不写到 DestRoot 之外（zip 来自历史备份，仍按不可信输入处理）。

    用法：
        . (Join-Path $PSScriptRoot 'lib/zip_layout.ps1')
        $rep = Expand-ZipComponent -ZipPath $zip -DestRoot $drillRoot -Leaf 'server-config'
        if ($rep.SkippedCount -gt 0) { ... }
        # 只分析不落盘（自检/测试用）：
        $rep2 = Test-ZipPathContract -ZipPath $zip -Leaf 'server-config'

.NOTES
    只依赖 .NET 基础类（System.IO.Compression），无第三方模块。PowerShell 5.1 可用。
#>

Add-Type -AssemblyName System.IO.Compression -ErrorAction SilentlyContinue
Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue

function Get-ZipLeafName {
    <#
    .SYNOPSIS
        包文件名 → Leaf（`world-20261112-043001/server-config.zip` → `server-config`）。
    #>
    param([Parameter(Mandatory)][string]$ZipPath)
    return [System.IO.Path]::GetFileNameWithoutExtension($ZipPath)
}

function Get-ZipEntryTargetPath {
    <#
    .SYNOPSIS
        按**包内路径契约**算一个 zip 条目的落点（相对 DestRoot 的 POSIX 路径）。唯一实现。

    .OUTPUTS
        pscustomobject: Entry / Rel / Stripped / IsDirectory / SkipReason
          Rel 为 $null 表示"不落盘"，SkipReason 说明原因（目录条目、越界、穿越等）。

    .EXAMPLE
        (Get-ZipEntryTargetPath -EntryName 'server-config/server/server.properties' -Leaf 'server-config').Rel
        # → server/server.properties，Stripped=$true
        (Get-ZipEntryTargetPath -EntryName 'server/server.properties' -Leaf 'server-config').Rel
        # → server/server.properties，Stripped=$false（旧包原样保留）
    #>
    param(
        [Parameter(Mandatory)][AllowEmptyString()][string]$EntryName,
        [Parameter(Mandatory)][string]$Leaf
    )

    $raw = $EntryName
    $norm = $raw.Replace('\', '/')

    if ($norm.EndsWith('/')) {
        return [pscustomobject]@{ Entry = $raw; Rel = $null; Stripped = $false; IsDirectory = $true; SkipReason = '目录条目（由文件条目自动建目录）' }
    }
    if ($norm.Trim().Length -eq 0) {
        return [pscustomobject]@{ Entry = $raw; Rel = $null; Stripped = $false; IsDirectory = $false; SkipReason = '空条目名' }
    }
    # 绝对路径 / 盘符：zip 是不可信输入，直接拒绝
    if ($norm.StartsWith('/') -or $norm -match '^[A-Za-z]:') {
        return [pscustomobject]@{ Entry = $raw; Rel = $null; Stripped = $false; IsDirectory = $false; SkipReason = '绝对路径条目（拒绝落到 DestRoot 之外）' }
    }

    $segs = @($norm -split '/' | Where-Object { $_ -ne '' })
    if ($segs.Count -eq 0) {
        return [pscustomobject]@{ Entry = $raw; Rel = $null; Stripped = $false; IsDirectory = $false; SkipReason = '空条目名' }
    }
    foreach ($s in $segs) {
        if ($s -eq '.' -or $s -eq '..') {
            return [pscustomobject]@{ Entry = $raw; Rel = $null; Stripped = $false; IsDirectory = $false; SkipReason = "路径穿越段（$s）" }
        }
    }

    # ★ 契约的唯一判别点：第一段 == Leaf 才剥
    $stripped = $false
    if ($segs[0] -eq $Leaf) {
        $stripped = $true
        if ($segs.Count -eq 1) {
            return [pscustomobject]@{ Entry = $raw; Rel = $null; Stripped = $true; IsDirectory = $false; SkipReason = '剥掉 Leaf 前缀后为空' }
        }
        $rest = @($segs[1..($segs.Count - 1)])
    } else {
        $rest = $segs
    }

    return [pscustomobject]@{ Entry = $raw; Rel = ($rest -join '/'); Stripped = $stripped; IsDirectory = $false; SkipReason = '' }
}

function Test-ZipPathContract {
    <#
    .SYNOPSIS
        只读分析一个包的所有条目在契约下的落点（不落盘）。自检与测试用。

    .OUTPUTS
        pscustomobject: ZipPath / Leaf / Entries[] / FileCount / StrippedCount / LegacyCount / Skipped[]
    #>
    param(
        [Parameter(Mandatory)][string]$ZipPath,
        [string]$Leaf
    )
    if (-not (Test-Path -LiteralPath $ZipPath)) { throw "压缩包不存在：$ZipPath" }
    if (-not $Leaf) { $Leaf = Get-ZipLeafName -ZipPath $ZipPath }

    $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    $entries = New-Object System.Collections.Generic.List[object]
    $skipped = New-Object System.Collections.Generic.List[object]
    $stripped = 0
    $legacy = 0
    $fileCount = 0
    try {
        foreach ($e in $archive.Entries) {
            $t = Get-ZipEntryTargetPath -EntryName $e.FullName -Leaf $Leaf
            $entries.Add([pscustomobject]@{
                    Entry = $e.FullName; Rel = $t.Rel; Stripped = $t.Stripped
                    IsDirectory = $t.IsDirectory; Bytes = $e.Length; SkipReason = $t.SkipReason
                })
            if ($null -eq $t.Rel) { $skipped.Add([pscustomobject]@{ Entry = $e.FullName; Reason = $t.SkipReason }); continue }
            $fileCount++
            if ($t.Stripped) { $stripped++ } else { $legacy++ }
        }
    } finally {
        $archive.Dispose()
    }
    return [pscustomobject]@{
        ZipPath = $ZipPath; Leaf = $Leaf; Entries = $entries.ToArray()
        FileCount = $fileCount; StrippedCount = $stripped; LegacyCount = $legacy
        Skipped = $skipped.ToArray(); SkippedCount = $skipped.Count
    }
}

function Expand-ZipComponent {
    <#
    .SYNOPSIS
        按**包内路径契约**真正解压一个组件包到 DestRoot（剥离 Leaf 前缀；兼容不带前缀的旧包）。

    .DESCRIPTION
        为什么不用 [IO.Compression.ZipFile]::ExtractToDirectory：
          1) 它不剥前缀 ⇒ server-config.zip 会落到 DestRoot/server-config/...（R8 #3 的错位）；
          2) .NET Framework 4.x 的两参重载**目标文件已存在就抛**（"already exists"），
             而恢复侧必须先放一份"最小可启动配置"才能起服，随后**必须被备份覆盖**。
        所以这里自己按条目落盘，语义固定：**同名文件一律覆盖**（备份即真相），
        覆盖了几个记在 Overwritten 里，便于断言"备份真的盖掉了合成基线"。

    .OUTPUTS
        pscustomobject: ZipPath / Leaf / DestRoot / Files[] / FileCount / StrippedCount /
                        LegacyCount / Overwritten / Skipped[] / SkippedCount / Bytes
    #>
    param(
        [Parameter(Mandatory)][string]$ZipPath,
        [Parameter(Mandatory)][string]$DestRoot,
        [string]$Leaf
    )
    if (-not (Test-Path -LiteralPath $ZipPath)) { throw "压缩包不存在：$ZipPath" }
    if (-not $Leaf) { $Leaf = Get-ZipLeafName -ZipPath $ZipPath }

    $destFull = [System.IO.Path]::GetFullPath($DestRoot).TrimEnd('\', '/')
    if (-not (Test-Path -LiteralPath $destFull)) {
        New-Item -ItemType Directory -Force -Path $destFull | Out-Null
    }
    $sep = [System.IO.Path]::DirectorySeparatorChar

    $files = New-Object System.Collections.Generic.List[object]
    $skipped = New-Object System.Collections.Generic.List[object]
    $stripped = 0
    $legacy = 0
    $overwritten = 0
    $bytes = [int64]0

    $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        foreach ($e in $archive.Entries) {
            $t = Get-ZipEntryTargetPath -EntryName $e.FullName -Leaf $Leaf
            if ($null -eq $t.Rel) {
                # 目录条目是正常的，不当成"跳过"（只在真的异常时计数）
                if (-not $t.IsDirectory) { $skipped.Add([pscustomobject]@{ Entry = $e.FullName; Reason = $t.SkipReason }) }
                continue
            }
            $targetFull = [System.IO.Path]::GetFullPath((Join-Path $destFull ($t.Rel -replace '/', '\')))
            # 双保险：算出来的落点必须在 DestRoot 之内
            if (-not $targetFull.StartsWith($destFull + $sep, [System.StringComparison]::OrdinalIgnoreCase)) {
                $skipped.Add([pscustomobject]@{ Entry = $e.FullName; Reason = "落点越界（$targetFull）" })
                continue
            }
            $dir = [System.IO.Path]::GetDirectoryName($targetFull)
            if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
            if (Test-Path -LiteralPath $targetFull) { $overwritten++ }

            $out = [System.IO.File]::Open($targetFull, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
            try {
                $in = $e.Open()
                try { $in.CopyTo($out) } finally { $in.Dispose() }
            } finally { $out.Dispose() }

            if ($t.Stripped) { $stripped++ } else { $legacy++ }
            $bytes += [int64]$e.Length
            $files.Add([pscustomobject]@{ Entry = $e.FullName; Rel = $t.Rel; Stripped = $t.Stripped; Bytes = [int64]$e.Length })
        }
    } finally {
        $archive.Dispose()
    }

    return [pscustomobject]@{
        ZipPath = $ZipPath; Leaf = $Leaf; DestRoot = $destFull
        Files = $files.ToArray(); FileCount = $files.Count
        StrippedCount = $stripped; LegacyCount = $legacy; Overwritten = $overwritten
        Skipped = $skipped.ToArray(); SkippedCount = $skipped.Count; Bytes = $bytes
    }
}

function Get-BytesSha256 ([byte[]]$Bytes) {
    # 只在内存里算哈希（server.properties 只有几 KB）：用于"落盘内容 == 包内条目"的断言
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return ([System.BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-', '') }
    finally { $sha.Dispose() }
}

function Get-ServerConfigPackFacts {
    <#
    .SYNOPSIS
        把"server-config.zip 是否按包内契约落位"变成可断言的事实（R8 #3）。

    .DESCRIPTION
        必须在**解压刚完成、还没覆盖演练端口/口令**的时刻调用：
          · ZipPropsEntry  —— zip 里映射到 server/server.properties 的那条条目名（$null = 包里没有）
          · ZipPropsSha    —— 该条目内容的 SHA256
          · LandedPropsSha —— 实际落盘的 <DrillRoot>/server/server.properties 的 SHA256
          · MisplacedLeafDir —— 是否出现了 <DrillRoot>/<Leaf>/（Leaf 前缀没剥的错位目录）

        两者相等 ⇒ 恢复出来的确实是**备份里那份**，而不是恢复脚本自己合成的最小配置。
        晚一步取就只能比到"已被改写后的"内容，证明不了来源 —— 这正是 R8 #3 那条假断言的成因：
        旧实现只看 Test-Path，而合成配置与备份配置落在同一个路径上，Test-Path 恒为真。
    #>
    param(
        [Parameter(Mandatory)]$Report,
        [Parameter(Mandatory)][string]$ZipPath,
        [Parameter(Mandatory)][string]$DrillRoot
    )
    $zipPropsEntry = $null
    $zipPropsSha = $null
    $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
    try {
        foreach ($en in $archive.Entries) {
            $t = Get-ZipEntryTargetPath -EntryName $en.FullName -Leaf $Report.Leaf
            if ($t.Rel -eq 'server/server.properties') {
                $zipPropsEntry = $en.FullName
                $ms = New-Object System.IO.MemoryStream
                try {
                    $st = $en.Open()
                    try { $st.CopyTo($ms) } finally { $st.Dispose() }
                    $zipPropsSha = Get-BytesSha256 -Bytes $ms.ToArray()
                } finally { $ms.Dispose() }
                break
            }
        }
    } finally { $archive.Dispose() }

    $landedProps = Join-Path (Join-Path $DrillRoot 'server') 'server.properties'
    $landedSha = $null
    if (Test-Path -LiteralPath $landedProps) {
        $landedSha = (Get-FileHash -LiteralPath $landedProps -Algorithm SHA256).Hash
    }
    return [pscustomobject]@{
        Leaf             = $Report.Leaf
        FileCount        = $Report.FileCount
        StrippedCount    = $Report.StrippedCount
        LegacyCount      = $Report.LegacyCount
        SkippedCount     = $Report.SkippedCount
        Overwritten      = $Report.Overwritten
        ZipPropsEntry    = $zipPropsEntry
        ZipPropsSha      = $zipPropsSha
        LandedPropsSha   = $landedSha
        LandedProps      = $landedProps
        MisplacedLeafDir = (Test-Path -LiteralPath (Join-Path $DrillRoot $Report.Leaf))
    }
}

function Test-ServerConfigPackContract {
    <#
    .SYNOPSIS
        判定"这次 server-config.zip 的恢复是否满足包内路径契约"（restore-drill 断言 15 的唯一判据）。

    .DESCRIPTION
        判据全是可执行事实（真解压的报告 + 落盘与包内条目的 SHA256），不看源码文本：
          a) 允许"全剥（新包）"或"全不剥（旧包）"，不许同一个包里两种混杂
          b) 包里声明的 server/server.properties 必须落在 <DrillRoot>/server/server.properties
          c) 落盘内容与包内条目**逐字节相同**（备份即真相，不是恢复脚本合成的基线）
          d) 不许出现 <DrillRoot>/<Leaf>/（Leaf 前缀没剥时的错位目录）
          e) 不许有条目被跳过（越界/穿越/落点为空）
        把恢复侧改回"直接 ExtractToDirectory 到根"⇒ b) c) d) 同时不成立（红）。

    .OUTPUTS
        pscustomobject: Ok / Problems[] / Detail
    #>
    param([Parameter(Mandatory)]$Facts)

    $bad = New-Object System.Collections.Generic.List[string]
    if ($Facts.StrippedCount -gt 0 -and $Facts.LegacyCount -gt 0) {
        $bad.Add("新旧布局混杂（剥 $($Facts.StrippedCount) / 不剥 $($Facts.LegacyCount)）")
    }
    if ($Facts.SkippedCount -gt 0) { $bad.Add("有 $($Facts.SkippedCount) 个条目被跳过（越界/穿越/落点为空）") }
    if ($Facts.MisplacedLeafDir) { $bad.Add("出现错位目录 $($Facts.Leaf)/（Leaf 前缀没剥）") }
    if (-not $Facts.ZipPropsEntry) { $bad.Add('包里没有 server/server.properties') }
    elseif (-not $Facts.LandedPropsSha) { $bad.Add('落位后缺 <drill>/server/server.properties') }
    elseif ($Facts.ZipPropsSha -ne $Facts.LandedPropsSha) { $bad.Add('落盘的 server.properties 与包内条目内容不同（读到的不是备份那份）') }

    $layout = $(if ($Facts.StrippedCount -gt 0) { "带Leaf前缀（剥 $($Facts.StrippedCount) 个）" } else { "旧包无前缀（原样 $($Facts.LegacyCount) 个）" })
    $same = [bool]($Facts.ZipPropsSha -and $Facts.ZipPropsSha -eq $Facts.LandedPropsSha)
    # Overwritten 只有"真解压报告"才有；只读分析（Test-ZipPathContract）传来的 Facts 没有这个字段
    $ow = $(if ($null -ne $Facts.Overwritten) { $Facts.Overwritten } else { 'n/a' })
    $detail = "布局=$layout；文件=$($Facts.FileCount)；覆盖已存在=$ow；内容与包内一致=$same"
    if ($bad.Count -gt 0) { $detail += '；' + ($bad -join '; ') }
    return [pscustomobject]@{ Ok = ($bad.Count -eq 0); Problems = $bad.ToArray(); Detail = $detail }
}

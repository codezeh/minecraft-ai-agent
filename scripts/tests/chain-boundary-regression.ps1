<#
.SYNOPSIS
    备份/启动链路边界回归（R8 #6 / #7 / #12 / #13）—— 离线可跑，全部直接调用被测的**真实判据库与真实脚本**。

.DESCRIPTION
    这四条都是"两边各说各话"型的缺陷，所以断言也都压在**唯一判据**上：

      #6 任务板按当前世界解析（scripts/lib/board_paths.ps1）
         缺陷：备份只接受"磁盘上恰好一个板库"，多一个就 throw ⇒ 用户保留第二个存档后每次备份都失败，
               报错还说"请显式指定"（脚本根本没有那个参数）。
         断言：两个存档并存时 Ok 仍为 $true（**不是错误**）、Current 指向 sidecar 的当前世界、
               sidecar 缺失时 Current=$null 但依然 Ok（= 默认全部备份）、单档/旧位置/空目录各自的结论；
               并断言本库**只读**（不生成 sidecar、不建目录）。

      #7 校验读 manifest（verify-world-backup.ps1 + Get-ManifestBoardKeys）
         缺陷：硬编码 bots/_board/board.sqlite ⇒ 新备份被判坏包（真实备份 136 通过 / 1 失败）。
         断言：manifest 里新位置/旧位置/多档的键都能被认出来；`*/board.sqlite` 之外的不误认。
         （真实备份 137/0 的实测在命令层，见报告。）

      #12 停止端复用 Node 判据（stop-panel.ps1 + lib/node_toolchain.ps1）
         缺陷：`$node = '<开发机绝对路径>'` 写死在停止脚本里；启动端上一轮已改成 lib 解析。
         断言：两个脚本 dot-source 的**是同一个文件**（解析成绝对路径后相等）；停止脚本里不再有
               指向 node.exe 的绝对路径字面量；真跑一次 `stop-panel.ps1 -DryRun`（只读分支）退出 0
               并打印判据来源。

      #13 演练认正式入口的 server.jar（scripts/lib/server_jar.ps1）
         缺陷：restore-drill 只查 paper-1.21.8-60.jar / paper-*.jar，而从零供给（provision）产出的是
               server/server.jar ⇒ 供给出来的机器上演练找不到 jar（本机残留 paper-*.jar 会掩盖）。
         断言：**只有 server.jar、没有任何 paper-*.jar** 时也能选中它；两者都在时优先 server.jar；
               只有 paper-*.jar 时兼容回退；都没有时 Ok=$false 且给可照做的原因。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\tests\chain-boundary-regression.ps1

.NOTES
    退出码：0 = 全部通过；1 = 有用例失败。
    安全边界：只在系统临时目录里造样本；不启动服务端、不写 server/ 与 backups/、不读键盘。
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$scriptsDir = Split-Path -Parent $PSScriptRoot
$root = Split-Path -Parent $scriptsDir

# 被测的真实判据库（唯一实现，脚本里 dot-source 的也是它们）
. (Join-Path $scriptsDir 'lib\board_paths.ps1')
. (Join-Path $scriptsDir 'lib\server_jar.ps1')

$script:pass = 0
$script:fail = 0

function Assert-That {
    param([string]$Name, [bool]$Cond, [string]$Detail = '')
    if ($Cond) {
        $script:pass++
        Write-Host ("PASS  {0}{1}" -f $Name, $(if ($Detail) { "  [$Detail]" } else { '' })) -ForegroundColor Green
    } else {
        $script:fail++
        Write-Host ("FAIL  {0}{1}" -f $Name, $(if ($Detail) { "  [$Detail]" } else { '' })) -ForegroundColor Red
    }
}

function New-TouchFile {
    param([string]$Path, [string]$Text = 'x')
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    Set-Content -LiteralPath $Path -Value $Text -Encoding ASCII
}

function Get-ScriptStringConstants {
    # AST 取字符串字面量（不读注释、不误伤文档）
    param([Parameter(Mandatory)][string]$Path)
    $tokens = $null
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path -LiteralPath $Path).Path, [ref]$tokens, [ref]$errors)
    if ($errors -and $errors.Count -gt 0) { throw ("解析失败：$Path：" + $errors[0].Message) }
    $nodes = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.StringConstantExpressionAst] }, $true)
    return @($nodes | ForEach-Object { $_.Value })
}

function Get-ScriptFunctionNames {
    # AST 取函数定义名（用于证明"本脚本没有第二套判据"）
    param([Parameter(Mandatory)][string]$Path)
    $tokens = $null
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path -LiteralPath $Path).Path, [ref]$tokens, [ref]$errors)
    if ($errors -and $errors.Count -gt 0) { throw ("解析失败：$Path：" + $errors[0].Message) }
    $defs = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)
    return @($defs | ForEach-Object { $_.Name })
}

function Get-ScriptParameterNames {
    # AST 取脚本 param() 块里的参数名（-OnlyCurrentWorld 这种是参数，不是字符串字面量）
    param([Parameter(Mandatory)][string]$Path)
    $tokens = $null
    $errors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path -LiteralPath $Path).Path, [ref]$tokens, [ref]$errors)
    if ($errors -and $errors.Count -gt 0) { throw ("解析失败：$Path：" + $errors[0].Message) }
    if ($null -eq $ast.ParamBlock) { return @() }
    return @($ast.ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath })
}

function Get-DotSourcedLibs {
    # 脚本里 dot-source 了哪些 .ps1（解析成绝对路径，便于"是不是同一个文件"的比较）
    param([Parameter(Mandatory)][string]$Path)
    $scriptDir = Split-Path -Parent (Resolve-Path -LiteralPath $Path).Path
    $out = New-Object System.Collections.Generic.List[string]
    foreach ($v in @(Get-ScriptStringConstants -Path $Path)) {
        if ($v -notmatch '\.ps1$') { continue }
        $cand = $v
        if (-not [System.IO.Path]::IsPathRooted($cand)) {
            # 形如 'lib/node_toolchain.ps1' 或 'lib\\node_toolchain.ps1'
            $cand = Join-Path $scriptDir ($cand -replace '/', '\')
        }
        try { $out.Add([System.IO.Path]::GetFullPath($cand)) } catch { }
    }
    return $out.ToArray()
}

$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('chain-' + [guid]::NewGuid().ToString('n').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tmpRoot | Out-Null
$origWorldDirEnv = $env:MC_WORLD_DIR

try {
    # ══════════════════════════════════════════════════════════════════
    Write-Host '==> #6 任务板：按当前世界解析（多存档并存不再是错误）' -ForegroundColor Cyan

    $repoA = Join-Path $tmpRoot 'repoA'
    $botsA = Join-Path $repoA 'mindcraft/bots'
    $worldA = Join-Path $repoA 'data/server/world'
    New-TouchFile -Path (Join-Path $botsA '_worlds/w-aaa/_board/board.sqlite') -Text 'AAA'
    New-TouchFile -Path (Join-Path $botsA '_worlds/w-bbb/_board/board.sqlite') -Text 'BBB'
    # 当前世界 sidecar 指 w-bbb
    New-TouchFile -Path (Join-Path $worldA 'world-id.json') -Text '{"schema":1,"id":"w-bbb"}'

    $sel = Resolve-BoardSelection -BotsDir $botsA -Root $repoA
    Assert-That '两个存档的板库并存 ⇒ Ok=$true（旧实现这里是 false/throw）' ($sel.Ok -eq $true) "ok=$($sel.Ok) reason=$($sel.Reason)"
    Assert-That '两个存档都进候选（= 默认"全部备份"的输入）' ($sel.Count -eq 2) "count=$($sel.Count)"
    Assert-That '按 sidecar 的当前世界优先，Current 指 w-bbb' `
    ([bool]($sel.Current -and $sel.Current.WorldId -eq 'w-bbb')) "current=$(if ($sel.Current) { $sel.Current.WorldId } else { '(null)' })"
    Assert-That '当前世界的板库 Rel 就是包内相对路径 _worlds/w-bbb/_board/board.sqlite' `
    ([bool]($sel.Current -and $sel.Current.Rel -eq '_worlds/w-bbb/_board/board.sqlite'))
    Assert-That '多档并存时给出的 Reason 说明"会全部备份"，不是错误文案' `
    ([bool]($sel.Reason -match '全部'))

    # sidecar 缺失：Current 解不出，但依然 Ok（备份全部），绝不 throw
    Remove-Item -LiteralPath (Join-Path $worldA 'world-id.json') -Force
    $selNoSidecar = Resolve-BoardSelection -BotsDir $botsA -Root $repoA
    Assert-That 'sidecar 缺失 ⇒ Current=$null 但 Ok 仍为 $true（不拒绝备份）' `
    ([bool]($selNoSidecar.Ok -and -not $selNoSidecar.Current)) "ok=$($selNoSidecar.Ok) sidecar=$($selNoSidecar.SidecarReason)"
    Assert-That 'sidecar 缺失 ⇒ 候选仍是 2 个（全部备份的输入不变）' ($selNoSidecar.Count -eq 2)
    Assert-That '本库只读：解析过程不会创建 world-id.json' `
    (-not (Test-Path -LiteralPath (Join-Path $worldA 'world-id.json')))

    # MC_WORLD_DIR 覆盖（与运行时的 currentWorldDir 同口径）
    $worldOverride = Join-Path $tmpRoot 'override-world'
    New-TouchFile -Path (Join-Path $worldOverride 'world-id.json') -Text '{"schema":1,"id":"w-aaa"}'
    $env:MC_WORLD_DIR = $worldOverride
    $selOverride = Resolve-BoardSelection -BotsDir $botsA -Root $repoA
    Assert-That 'MC_WORLD_DIR 覆盖生效：Current 跟着变成 w-aaa' `
    ([bool]($selOverride.Current -and $selOverride.Current.WorldId -eq 'w-aaa')) `
        "current=$(if ($selOverride.Current) { $selOverride.Current.WorldId } else { '(null)' })"
    $env:MC_WORLD_DIR = $origWorldDirEnv

    # 单存档：就是当前世界
    $repoB = Join-Path $tmpRoot 'repoB'
    $botsB = Join-Path $repoB 'mindcraft/bots'
    New-TouchFile -Path (Join-Path $botsB '_worlds/w-solo/_board/board.sqlite') -Text 'SOLO'
    $selSolo = Resolve-BoardSelection -BotsDir $botsB -Root $repoB
    Assert-That '只有一份板库时它就是当前世界（运行时同款退化顺序）' `
    ([bool]($selSolo.Ok -and $selSolo.Current -and $selSolo.Current.WorldId -eq 'w-solo'))

    # 旧位置兼容
    $repoC = Join-Path $tmpRoot 'repoC'
    $botsC = Join-Path $repoC 'mindcraft/bots'
    New-TouchFile -Path (Join-Path $botsC '_board/board.sqlite') -Text 'LEGACY'
    $selLegacy = Resolve-BoardSelection -BotsDir $botsC -Root $repoC
    Assert-That '旧位置 bots/_board/board.sqlite 仍被认作候选（且标记 IsLegacy）' `
    ([bool]($selLegacy.Ok -and $selLegacy.Count -eq 1 -and $selLegacy.Boards[0].IsLegacy))

    # 空目录：这才是错误
    $repoD = Join-Path $tmpRoot 'repoD'
    $botsD = Join-Path $repoD 'mindcraft/bots'
    New-Item -ItemType Directory -Force -Path $botsD | Out-Null
    $selEmpty = Resolve-BoardSelection -BotsDir $botsD -Root $repoD
    Assert-That '一个板库都没有 ⇒ Ok=$false（备份确实会丢任务板，必须拒绝）' ($selEmpty.Ok -eq $false)

    # 恢复/校验侧：当前世界选中，不唯一时不猜
    $pick = Select-BoardForRestore -Boards $sel.Boards -CurrentWorldId 'w-aaa'
    Assert-That '恢复侧：按当前世界 id 选中对应板库' `
    ([bool]($pick.Ok -and $pick.Board.WorldId -eq 'w-aaa'))
    $pickPref = Select-BoardForRestore -Boards $sel.Boards -CurrentWorldId 'w-aaa' -PreferredRel '_worlds/w-bbb/_board/board.sqlite'
    Assert-That '恢复侧：manifest 记录的 boardCurrent 优先于 id 推断' `
    ([bool]($pickPref.Ok -and $pickPref.Board.WorldId -eq 'w-bbb'))
    $pickAmb = Select-BoardForRestore -Boards $sel.Boards -CurrentWorldId $null
    Assert-That '恢复侧：多档且解不出当前世界 ⇒ Ok=$false 并列出候选（不静默挑第一个）' `
    ([bool](-not $pickAmb.Ok -and $pickAmb.Candidates.Count -eq 2)) $pickAmb.Reason

    # —— 演练侧（Resolve-DrillBoard）：manifest + 解压出来的世界 sidecar 决定用哪一份 ——
    $drillRootFix = Join-Path $tmpRoot 'drill-fix'
    New-TouchFile -Path (Join-Path $drillRootFix 'server/world/world-id.json') -Text '{"schema":1,"id":"w-aaa"}'
    $entryTwo = [pscustomobject]@{
        databases    = [ordered]@{
            'bots/_worlds/w-aaa/_board/board.sqlite' = @{ tables = @{ jobs = 1 } }
            'bots/_worlds/w-bbb/_board/board.sqlite' = @{ tables = @{ jobs = 2 } }
        }
        boardCurrent = 'bots/_worlds/w-bbb/_board/board.sqlite'
    }
    $rb1 = Resolve-DrillBoard -DrillRoot $drillRootFix -BotsEntry $entryTwo
    Assert-That '演练侧：manifest.boardCurrent 优先（多档时选它记的那份）' `
    ([bool]($rb1.Ok -and $rb1.Rel -eq 'bots/_worlds/w-bbb/_board/board.sqlite')) "rel=$($rb1.Rel)"

    $entryNoCurrent = [pscustomobject]@{
        databases = [ordered]@{
            'bots/_worlds/w-aaa/_board/board.sqlite' = @{ tables = @{ jobs = 1 } }
            'bots/_worlds/w-bbb/_board/board.sqlite' = @{ tables = @{ jobs = 2 } }
        }
    }
    $rb2 = Resolve-DrillBoard -DrillRoot $drillRootFix -BotsEntry $entryNoCurrent
    Assert-That '演练侧：没有 boardCurrent 时按解压出来的世界 sidecar 选（w-aaa）' `
    ([bool]($rb2.Ok -and $rb2.Rel -eq 'bots/_worlds/w-aaa/_board/board.sqlite')) "rel=$($rb2.Rel) sidecar=$($rb2.SidecarReason)"

    # 拿掉 sidecar ⇒ 多档且无信息 ⇒ 必须报"不唯一"（绝不静默挑第一个）
    Remove-Item -LiteralPath (Join-Path $drillRootFix 'server/world/world-id.json') -Force
    $rb3 = Resolve-DrillBoard -DrillRoot $drillRootFix -BotsEntry $entryNoCurrent
    Assert-That '演练侧：多档且 sidecar 也缺 ⇒ Ok=$false 且列出候选（不猜）' `
    ([bool](-not $rb3.Ok -and @($rb3.Candidates).Count -eq 2)) $rb3.Reason

    # 老备份（manifest 无 databases 记录）⇒ 旧路径回退
    $rb4 = Resolve-DrillBoard -DrillRoot $drillRootFix -BotsEntry ([pscustomobject]@{})
    Assert-That '演练侧：老备份（无 databases 记录）回退旧路径 bots/_board/board.sqlite' `
    ([bool]($rb4.Ok -and $rb4.UsedFallback -and $rb4.Rel -eq 'bots/_board/board.sqlite')) "rel=$($rb4.Rel)"

    # 单档 + 无 sidecar ⇒ 唯一候选
    $entryOne = [pscustomobject]@{ databases = [ordered]@{ 'bots/_worlds/w-solo/_board/board.sqlite' = @{} } }
    $rb5 = Resolve-DrillBoard -DrillRoot $drillRootFix -BotsEntry $entryOne
    Assert-That '演练侧：唯一候选时直接用它' `
    ([bool]($rb5.Ok -and $rb5.Rel -eq 'bots/_worlds/w-solo/_board/board.sqlite'))

    # —— 接线断言：备份脚本用的是这份判据，而不是自己那份"多于一个就报错"的旧实现 ——
    $backupPath = Join-Path $scriptsDir 'backup-world.ps1'
    $backupLibs = @(Get-DotSourcedLibs -Path $backupPath)
    Assert-That 'backup-world 引用 board_paths.ps1 判据库' `
    (@($backupLibs | Where-Object { $_ -like '*board_paths.ps1' }).Count -eq 1)
    $backupFuncs = @(Get-ScriptFunctionNames -Path $backupPath)
    Assert-That 'backup-world 不再自带 Resolve-BotsBoardPath（第二套判据已删除）' `
    (@($backupFuncs | Where-Object { $_ -eq 'Resolve-BotsBoardPath' }).Count -eq 0) ($backupFuncs -join ', ')
    $backupConsts = @(Get-ScriptStringConstants -Path $backupPath)
    Assert-That 'backup-world 不再出现"请显式指定"的旧拒绝文案（多档并存不是错误）' `
    (@($backupConsts | Where-Object { $_ -match '请显式指定' }).Count -eq 0)
    $backupParams = @(Get-ScriptParameterNames -Path $backupPath)
    Assert-That 'backup-world 有 -OnlyCurrentWorld 开关（收窄范围靠参数，不靠报错）' `
    (@($backupParams | Where-Object { $_ -eq 'OnlyCurrentWorld' }).Count -eq 1) ($backupParams -join ', ')

    # ══════════════════════════════════════════════════════════════════
    Write-Host '==> #7 校验：任务板路径以 manifest 为准' -ForegroundColor Cyan

    $newShape = [ordered]@{
        'bots/_worlds/w-20261113-96c12b98/_board/board.sqlite'         = @{ method = 'VACUUM INTO' }
        'plugins/CoreProtect/database.db'                              = @{ method = 'VACUUM INTO' }
    }
    $kNew = @(Get-ManifestBoardKeys -Databases $newShape)
    Assert-That '新备份（_worlds/<id>/_board）的板库键被认出' `
    ([bool]($kNew.Count -eq 1 -and $kNew[0] -eq 'bots/_worlds/w-20261113-96c12b98/_board/board.sqlite')) ($kNew -join ', ')
    Assert-That '非板库的库键（CoreProtect）不被误认' (@($kNew | Where-Object { $_ -like '*CoreProtect*' }).Count -eq 0)

    $legacyShape = [ordered]@{ 'bots/_board/board.sqlite' = @{ method = 'VACUUM INTO' } }
    $kLegacy = @(Get-ManifestBoardKeys -Databases $legacyShape)
    Assert-That '旧备份（bots/_board/board.sqlite）仍被认出（兼容）' `
    ([bool]($kLegacy.Count -eq 1 -and $kLegacy[0] -eq 'bots/_board/board.sqlite'))

    $multiShape = [ordered]@{
        'bots/_worlds/w-a/_board/board.sqlite' = @{}
        'bots/_worlds/w-b/_board/board.sqlite' = @{}
    }
    Assert-That '多存档备份的板库键全部认出（2 个）' (@(Get-ManifestBoardKeys -Databases $multiShape).Count -eq 2)
    Assert-That '没有 databases 字段时返回空（不抛）' (@(Get-ManifestBoardKeys -Databases $null).Count -eq 0)

    # ══════════════════════════════════════════════════════════════════
    Write-Host '==> #12 停止端：与启动端共用同一份 Node 判据' -ForegroundColor Cyan

    $startPanel = Join-Path $scriptsDir 'start-panel.ps1'
    $stopPanel = Join-Path $scriptsDir 'stop-panel.ps1'
    $startLibs = @(Get-DotSourcedLibs -Path $startPanel)
    $stopLibs = @(Get-DotSourcedLibs -Path $stopPanel)
    $startNodeLib = @($startLibs | Where-Object { $_ -like '*node_toolchain.ps1' })
    $stopNodeLib = @($stopLibs | Where-Object { $_ -like '*node_toolchain.ps1' })
    Assert-That '启动端 dot-source 了 node_toolchain.ps1' ($startNodeLib.Count -eq 1) ($startNodeLib -join ', ')
    Assert-That '停止端 dot-source 了 node_toolchain.ps1' ($stopNodeLib.Count -eq 1) ($stopNodeLib -join ', ')
    Assert-That '两端 dot-source 的是**同一个文件**（同一份判据，不是各写一份）' `
    ([bool]($startNodeLib.Count -eq 1 -and $stopNodeLib.Count -eq 1 -and
            [string]::Equals($startNodeLib[0], $stopNodeLib[0], [StringComparison]::OrdinalIgnoreCase))) `
        "start=$($startNodeLib -join '') stop=$($stopNodeLib -join '')"

    $stopConsts = @(Get-ScriptStringConstants -Path $stopPanel)
    $hardcoded = @($stopConsts | Where-Object { $_ -match '^[A-Za-z]:[\\/].*node(\.exe)?$' })
    Assert-That '停止端不再有指向 node 的绝对路径字面量（AST 级，不看注释）' ($hardcoded.Count -eq 0) ($hardcoded -join ', ')
    $stopResolveCalls = @($stopConsts | Where-Object { $_ -match 'lib[\\/]node_toolchain\.ps1' })
    Assert-That '停止端确实引用了判据库路径' ($stopResolveCalls.Count -ge 1) ($stopResolveCalls -join ', ')

    # 真跑只读分支（-DryRun：不连服务端、不读键盘、不做备份）
    $dryOut = & powershell -NoProfile -ExecutionPolicy Bypass -File $stopPanel -DryRun 2>&1
    $dryCode = $LASTEXITCODE
    $dryText = ($dryOut -join "`n")
    Assert-That 'stop-panel.ps1 -DryRun 真跑退出码 0' ($dryCode -eq 0) "exit=$dryCode"
    Assert-That '-DryRun 打印了解析出的 node 路径与版本' `
    ([bool]($dryText -match 'node\s*=\s*[A-Za-z]:') -and ($dryText -match 'node 版本')) 
    Assert-That '-DryRun 明确说出判据库与启动端是同一份' ([bool]($dryText -match 'node_toolchain\.ps1'))
    Assert-That '-DryRun 没有真的去连服务端（没有"停止面板/优雅关服"流程输出）' `
    (-not ($dryText -match '自动备份：'))

    # ══════════════════════════════════════════════════════════════════
    Write-Host '==> #13 演练：认正式入口的 server/server.jar' -ForegroundColor Cyan

    # ① 只有 server.jar、没有任何 paper-*.jar —— 从零供给（provision）后的真实形状
    $srvOnly = Join-Path $tmpRoot 'srv-only-server-jar'
    New-TouchFile -Path (Join-Path $srvOnly 'server.jar') -Text 'JAR'
    New-TouchFile -Path (Join-Path $srvOnly 'libraries/readme.txt') -Text 'libs'
    $j1 = Resolve-ServerJar -ServerDir $srvOnly
    Assert-That '只有 server.jar（零 pip paper-*）时能找到 jar' `
    ([bool]($j1.Ok -and $j1.Kind -eq 'server.jar')) "path=$($j1.Path) kind=$($j1.Kind)"
    Assert-That '零 paper-* 时选中的就是 server/server.jar' `
    ([bool]($j1.Path -and [string]::Equals($j1.Path, (Join-Path $srvOnly 'server.jar'), [StringComparison]::OrdinalIgnoreCase)))

    # ② 两者都在 —— 必须优先 server.jar（本机残留 paper-*.jar 不得掩盖 #13）
    $srvBoth = Join-Path $tmpRoot 'srv-both'
    New-TouchFile -Path (Join-Path $srvBoth 'server.jar') -Text 'JAR'
    New-TouchFile -Path (Join-Path $srvBoth 'paper-1.21.8-60.jar') -Text 'PAPER'
    $j2 = Resolve-ServerJar -ServerDir $srvBoth
    Assert-That 'server.jar 与 paper-*.jar 并存 ⇒ 优先 server.jar' `
    ([bool]($j2.Ok -and $j2.Kind -eq 'server.jar')) "path=$(Split-Path -Leaf $j2.Path) kind=$($j2.Kind)"
    Assert-That '优先命中即返回（候选里不含未探测的 paper-*，证明没有先试 paper）' `
    (@($j2.Candidates | Where-Object { $_ -like '*paper-*' }).Count -eq 0) '命中即返回，候选只含已走过的路径'

    # ③ 只有 paper-*.jar —— 老布局兼容
    $srvPaper = Join-Path $tmpRoot 'srv-paper'
    New-TouchFile -Path (Join-Path $srvPaper 'paper-1.21.8-60.jar') -Text 'PAPER'
    $j3 = Resolve-ServerJar -ServerDir $srvPaper
    Assert-That '只有 paper-*.jar 时兼容回退（kind=paper）' `
    ([bool]($j3.Ok -and $j3.Kind -eq 'paper')) "path=$(Split-Path -Leaf $j3.Path) kind=$($j3.Kind)"

    # ④ 都没有 —— 必须如实失败并给出可照做的原因
    $srvNone = Join-Path $tmpRoot 'srv-none'
    New-Item -ItemType Directory -Force -Path $srvNone | Out-Null
    $j4 = Resolve-ServerJar -ServerDir $srvNone
    Assert-That '一个 jar 都没有 ⇒ Ok=$false 且原因点名 server.jar' `
    ([bool](-not $j4.Ok -and $j4.Reason -match 'server\.jar')) $j4.Reason

    # ⑤ 还原演练脚本确实走这份判据（而不是又写死 paper-*）
    $drillPath = Join-Path $scriptsDir 'restore-drill.ps1'
    $drillConsts = @(Get-ScriptStringConstants -Path $drillPath)
    $drillUsesLib = @($drillConsts | Where-Object { $_ -match 'lib[\\/]server_jar\.ps1' })
    Assert-That 'restore-drill 引用 server_jar.ps1 判据库' ($drillUsesLib.Count -ge 1)
    $drillHardcode = @($drillConsts | Where-Object { $_ -eq 'server/paper-1.21.8-60.jar' })
    Assert-That 'restore-drill 不再写死 paper-1.21.8-60.jar 这个具体文件名' ($drillHardcode.Count -eq 0)
}
catch {
    $script:fail++
    Write-Host "FAIL  用例执行中断：$($_.Exception.Message)" -ForegroundColor Red
    Write-Host $_.ScriptStackTrace -ForegroundColor DarkGray
}
finally {
    $env:MC_WORLD_DIR = $origWorldDirEnv
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ''
if ($script:fail -eq 0) {
    Write-Host "PASS  备份/启动链路边界回归：$($script:pass) 条断言全部通过" -ForegroundColor Green
    exit 0
} else {
    Write-Host "FAIL  备份/启动链路边界回归：$($script:pass) 通过 / $($script:fail) 失败" -ForegroundColor Red
    exit 1
}

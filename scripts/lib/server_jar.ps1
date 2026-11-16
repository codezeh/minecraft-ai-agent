<#
.SYNOPSIS
    服务端 jar 的定位 —— **唯一实现**（恢复演练 / 备份占用判据 / 运维检查共用）。

.DESCRIPTION
    为什么有这份文件（R8 #13）：
      `provision.ps1` 从零供给时统一产出 `<server>/server.jar`，正式启动入口
      （`start-panel.ps1`）也只认 `server\server.jar`；但 `restore-drill.ps1` 只查
      `paper-1.21.8-60.jar` 或 `paper-*.jar` ⇒ **从零供给的机器上恢复演练找不到 jar**，
      演练直接在前置条件就失败（而"本机恰好还留着一份 paper-*.jar"会把这个问题完全掩盖）。

    解析顺序（与正式启动入口一致，老布局留作兼容）：
      ① `<ServerDir>/server.jar`（唯一正式文件名：provision 产出 / start-panel 校验）
      ② `paper-*.jar`（历史命名；取文件名倒序的第一个，保证同一台机器每次结果一致）
      ③ `spigot-*.jar` / `purpur-*.jar`（同属"服务端可执行 jar"的历史命名，仅兜底）

    ★ 断言必须能在"只有 server.jar、没有任何 paper-*.jar"时也成立 ——
      所以顺序写死为 server.jar 优先，本机多出来的 paper-*.jar 不会掩盖缺陷。

    用法：
        . (Join-Path $PSScriptRoot 'lib/server_jar.ps1')
        $j = Resolve-ServerJar -ServerDir (Join-Path $root 'data/server')
        if (-not $j.Ok) { throw $j.Reason }
        Copy-Item -LiteralPath $j.Path -Destination ... -Force
#>

function Resolve-ServerJar {
    <#
    .SYNOPSIS
        在 ServerDir 里找服务端可执行 jar，返回选中的文件与"按什么规则选中的"。

    .OUTPUTS
        pscustomobject: Ok / Path / Kind（server.jar | paper | spigot | purpur）/ Candidates[] / Reason
    #>
    param(
        [Parameter(Mandatory)][string]$ServerDir,
        [string]$PreferredName = 'server.jar'
    )

    $candidates = New-Object System.Collections.Generic.List[string]
    if (-not (Test-Path -LiteralPath $ServerDir)) {
        return [pscustomobject]@{ Ok = $false; Path = $null; Kind = $null; Candidates = @(); Reason = "服务端目录不存在：$ServerDir" }
    }

    # ① 正式文件名（provision 产出、start-panel 校验的那一个）
    if ($PreferredName) {
        $preferred = Join-Path $ServerDir $PreferredName
        if (Test-Path -LiteralPath $preferred) {
            $candidates.Add($preferred)
            return [pscustomobject]@{ Ok = $true; Path = $preferred; Kind = 'server.jar'; Candidates = $candidates.ToArray(); Reason = '' }
        }
    }

    # ② / ③ 历史命名：按"固定顺序 + 文件名倒序"取，避免每次跑选中不同的 jar
    $legacyPatterns = @(
        @{ Pattern = 'paper-*.jar'; Kind = 'paper' },
        @{ Pattern = 'spigot-*.jar'; Kind = 'spigot' },
        @{ Pattern = 'purpur-*.jar'; Kind = 'purpur' }
    )
    foreach ($lp in $legacyPatterns) {
        $hits = @(Get-ChildItem -LiteralPath $ServerDir -Filter $lp.Pattern -File -ErrorAction SilentlyContinue |
                Sort-Object Name -Descending)
        foreach ($h in $hits) { $candidates.Add($h.FullName) }
        if ($hits.Count -gt 0) {
            return [pscustomobject]@{
                Ok = $true; Path = $hits[0].FullName; Kind = $lp.Kind
                Candidates = $candidates.ToArray()
                Reason = ("没有 {0}，退回历史命名 {1}" -f $PreferredName, $lp.Pattern)
            }
        }
    }

    return [pscustomobject]@{
        Ok = $false; Path = $null; Kind = $null; Candidates = @()
        Reason = ("{0} 里找不到服务端 jar：既没有 {1}，也没有 paper-*.jar / spigot-*.jar / purpur-*.jar" -f $ServerDir, $PreferredName)
    }
}

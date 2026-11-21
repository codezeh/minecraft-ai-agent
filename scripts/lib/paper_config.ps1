# ============================================================================
# paper_config.ps1 —— 「要供给哪个版本的 Paper」的**唯一读取实现**
#
# 为什么有这份文件（t3-clean-checkout / P1）：
#   以前 provision.ps1 读 `data/server/.paper-url` 拿下载地址，而 `.gitignore` 只放行
#   data/server 下几个**文本配置白名单**（bukkit.yml / server.properties.example / ...），
#   `.paper-url` 不在里面 ⇒ 干净检出里**必然没有这个文件** ⇒ provision 在「配置读取」
#   阶段就 `exit 2`，连 `-JarFile <本地 jar>` 这条完全离线的路径都走不到。
#   「本机恰好有这个文件」把缺陷整个掩盖了。
#
#   现在版本/地址/指纹是**入库**的 config/paper.json（schema 见 config/paper.json 本体）。
#   读取顺序（先命中先用，后面的不看）：
#     ① <ServerDir>/paper.json      —— 本地覆盖（同格式、同样入库，用于临时钉某个 build）
#     ② <Root>/config/paper.json    —— 入库真源
#     ③ <ServerDir>/.paper-url      —— **已废弃**的旧文件，仅在 ①② 都没有时兼容读取
#   三者都没有 ⇒ Ok=$false（**不抛异常、不 exit**）：调用方决定怎么办 ——
#   provision 仍允许用 `-JarFile` 离线供给，只是不做指纹校验。
#
# 约定：
#   · 本文件只做「读 + 校验 + 归一化」，不下载、不写文件、不 exit、不 Set-StrictMode
#     （dot-source 的 Set-StrictMode 会漏到调用方作用域，把别人的 `$null` 变成异常）。
#   · 路径布局的真源仍是 scripts/lib/repo_paths.ps1；本文件的默认值只为
#     「直接调用」方便，provision/e2e 都显式传入从 repo_paths 取到的路径。
# ============================================================================

function Get-PaperProp {
    <# 读 PSCustomObject 的字符串属性；缺属性/为 null 时返回 ''（不抛）。 #>
    param([object]$Object, [string]$Name)
    if ($null -eq $Object) { return '' }
    $p = $Object.PSObject.Properties[$Name]
    if ($null -eq $p) { return '' }
    if ($null -eq $p.Value) { return '' }
    return ([string]$p.Value)
}

function New-PaperConfigResult {
    <#
    .SYNOPSIS
        把「一份来源」归一化成统一结构，并就地校验（地址是否 http、sha256 是否 64 位十六进制）。
    .OUTPUTS
        pscustomobject: Ok / Source / SourcePath / Version / MinecraftVersion / Build /
                        FileName / Url / Sha256 / Warnings[] / Reason
    #>
    param(
        [object]$Object,
        [string]$Source,
        [string]$SourcePath
    )

    $warnings = New-Object System.Collections.Generic.List[string]
    $res = [pscustomobject]@{
        Ok             = $false
        Source         = $Source
        SourcePath     = $SourcePath
        Version        = (Get-PaperProp $Object 'version')
        MinecraftVersion = (Get-PaperProp $Object 'minecraftVersion')
        Build          = (Get-PaperProp $Object 'build')
        FileName       = (Get-PaperProp $Object 'fileName')
        Url            = (Get-PaperProp $Object 'url')
        Sha256         = ((Get-PaperProp $Object 'sha256')).ToLower()
        Warnings       = @()
        Reason         = ''
    }

    if (-not $res.Url) {
        $res.Reason = "配置里没有 url 字段：$SourcePath"
        $res.Warnings = $warnings.ToArray()
        return $res
    }
    if ($res.Url -notmatch '^https?://') {
        $res.Reason = ("url 不是 http(s) 地址（$SourcePath）：{0}" -f $res.Url)
        $res.Warnings = $warnings.ToArray()
        return $res
    }

    # 文件名：没写就从 URL 末段取（PaperMC fill-data 的 URL 末段就是 paper-<ver>-<build>.jar）
    $urlLeaf = ''
    try { $urlLeaf = [System.IO.Path]::GetFileName(([uri]$res.Url).AbsolutePath) } catch { }
    if (-not $res.FileName) {
        $res.FileName = $urlLeaf
    }
    elseif ($urlLeaf -and $res.FileName -ne $urlLeaf) {
        $warnings.Add(("fileName ({0}) 与 url 末段 ({1}) 不一致 —— 以 url 为准下载") -f $res.FileName, $urlLeaf)
    }

    # sha256：入库配置里必须有；缺了也不许"假装校验过"，但可以从 URL 指纹段推断
    # （PaperMC `fill-data` 的 URL 最后一段就是文件 sha256 —— 旧 .paper-url 只有 URL，
    #  靠这一条才不至于丢掉指纹校验，与修复前的行为一致）。
    if (-not $res.Sha256) {
        if ($res.Url -match '([0-9a-fA-F]{64})') {
            $res.Sha256 = $Matches[1].ToLower()
            $warnings.Add('配置里没有 sha256 字段 ⇒ 从 url 的指纹段推断（PaperMC CDN 用文件指纹做对象名）')
        }
        else {
            $warnings.Add('配置里没有 sha256、url 里也没有指纹段 ⇒ 供给时**不做**指纹校验（只可能是本地覆盖文件）')
        }
    }
    elseif ($res.Sha256 -notmatch '^[0-9a-f]{64}$') {
        $warnings.Add(("sha256 不是 64 位十六进制，忽略指纹校验：{0}" -f $res.Sha256))
        $res.Sha256 = ''
    }
    else {
        # 地址末段常是同一个指纹（PaperMC CDN 用指纹做对象名）；不一致说明配置被人手工改过一半
        if ($urlLeaf -and ($urlLeaf -notmatch '^[0-9a-f]{64}$') -and ($res.Url -match '([0-9a-fA-F]{64})') -and ($Matches[1].ToLower() -ne $res.Sha256)) {
            $warnings.Add('url 里的指纹段与 sha256 字段不一致 —— 以 sha256 字段为准校验')
        }
    }

    if (-not $res.Version) {
        $res.Version = $(if ($res.MinecraftVersion -and $res.Build) { "{0}-{1}" -f $res.MinecraftVersion, $res.Build } else { $res.FileName })
    }

    $res.Ok = $true
    $res.Reason = 'ok'
    $res.Warnings = $warnings.ToArray()
    return $res
}

function Read-PaperJsonFile {
    <#
    .SYNOPSIS
        读一份 paper.json 并返回 @{Ok;Object;Reason}。解析失败不抛，交给调用方决定是否换来源。
    #>
    param([Parameter(Mandatory)][string]$Path)
    $raw = ''
    try { $raw = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 }
    catch { return @{ Ok = $false; Object = $null; Reason = ("读不了文件：{0}" -f $_.Exception.Message) } }
    if (-not $raw -or -not $raw.Trim()) {
        return @{ Ok = $false; Object = $null; Reason = '文件是空的' }
    }
    try { $obj = $raw | ConvertFrom-Json }
    catch { return @{ Ok = $false; Object = $null; Reason = ("JSON 解析失败：{0}" -f $_.Exception.Message) } }
    if ($null -eq $obj) { return @{ Ok = $false; Object = $null; Reason = 'JSON 解析结果是 null' } }
    return @{ Ok = $true; Object = $obj; Reason = '' }
}

function Get-PaperConfig {
    <#
    .SYNOPSIS
        解析「该供给哪个 Paper」：返回统一结构 + 用到的是哪个来源（不再因为旧文件缺失而失败）。

    .PARAMETER Root
        仓库根（默认由本文件位置推出）。只用于拼默认路径。
    .PARAMETER ConfigPath
        config/paper.json 的完整路径（默认 <Root>/config/paper.json）。
    .PARAMETER ServerDir
        服务端目录（默认 <Root>/data/server）—— 里面对应的 paper.json / .paper-url 会被优先看。

    .OUTPUTS
        见 New-PaperConfigResult：Ok / Source / SourcePath / Version / MinecraftVersion /
        Build / FileName / Url / Sha256 / Warnings[] / Reason。
        Ok=$false 时 Reason 是「三个来源都试过还差什么」的人话说明。
    #>
    param(
        [string]$Root = '',
        [string]$ConfigPath = '',
        [string]$ServerDir = ''
    )

    if (-not $Root) { $Root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../../')).Path }
    if (-not $ConfigPath) { $ConfigPath = Join-Path $Root 'config/paper.json' }
    if (-not $ServerDir) { $ServerDir = Join-Path $Root 'data/server' }

    $warnings = New-Object System.Collections.Generic.List[string]

    # ① 本地覆盖 ② 入库真源 —— 同一套 schema，命中即用
    $candidates = @(
        @{ Path = (Join-Path $ServerDir 'paper.json'); Label = 'data/server/paper.json（本地覆盖）' },
        @{ Path = $ConfigPath; Label = 'config/paper.json（入库真源）' }
    )
    foreach ($c in $candidates) {
        if (-not (Test-Path -LiteralPath $c.Path)) { continue }
        $read = Read-PaperJsonFile -Path $c.Path
        if (-not $read.Ok) {
            $warnings.Add(("{0} 不可用：{1}（继续看下一个来源）" -f $c.Label, $read.Reason))
            continue
        }
        $res = New-PaperConfigResult -Object $read.Object -Source $c.Label -SourcePath $c.Path
        if (-not $res.Ok) {
            $warnings.Add(("{0} 不合法：{1}（继续看下一个来源）" -f $c.Label, $res.Reason))
            continue
        }
        $all = New-Object System.Collections.Generic.List[string]
        foreach ($w in $warnings) { $all.Add($w) }
        foreach ($w in $res.Warnings) { $all.Add($w) }
        $res.Warnings = $all.ToArray()
        return $res
    }

    # ③ 旧文件：已废弃，但兼容读取（否则老机器升级上来的人会突然没了供给线索）
    $legacy = Join-Path $ServerDir '.paper-url'
    if (Test-Path -LiteralPath $legacy) {
        $raw = ((Get-Content -LiteralPath $legacy -Raw -Encoding UTF8) | Out-String).Trim()
        if ($raw -match '^https?://') {
            $legacyObj = [pscustomobject]@{ url = $raw }
            $res = New-PaperConfigResult -Object $legacyObj -Source 'data/server/.paper-url（已废弃，仅兼容）' -SourcePath $legacy
            if ($res.Ok) {
                $all = New-Object System.Collections.Generic.List[string]
                $all.Add(('data/server/.paper-url 已废弃：请把版本/地址/sha256 写进入库的 config/paper.json（本文件不会被 git 跟踪，干净检出里没有它）'))
                foreach ($w in $warnings) { $all.Add($w) }
                foreach ($w in $res.Warnings) { $all.Add($w) }
                $res.Warnings = $all.ToArray()
                return $res
            }
            $warnings.Add(('data/server/.paper-url 不可用：' + $res.Reason))
        }
        else {
            $warnings.Add('data/server/.paper-url 的内容不是 URL，已忽略')
        }
    }

    $hint = ("三个来源都没有可用的 Paper 配置：{0} / {1} / {2}" -f (Join-Path $ServerDir 'paper.json'), $ConfigPath, $legacy)
    return [pscustomobject]@{
        Ok               = $false
        Source           = 'none'
        SourcePath       = ''
        Version          = ''
        MinecraftVersion = ''
        Build            = ''
        FileName         = ''
        Url              = ''
        Sha256           = ''
        Warnings         = $warnings.ToArray()
        Reason           = $hint
    }
}

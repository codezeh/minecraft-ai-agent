#Requires -Version 5.1
<#
.SYNOPSIS
    Paper 供给线索（config/paper.json）与「干净检出能供给」的离线回归 —— 全部真跑，不读注释。

.DESCRIPTION
    这个回归为什么必须存在（t3-clean-checkout / P1）：
      旧实现里 provision.ps1 读 `data/server/.paper-url` 拿 Paper 下载地址，而 `.gitignore`
      只放行 data/server 下几个**文本白名单**（bukkit.yml / server.properties.example / …），
      `.paper-url` 不在其中 ⇒ **干净检出里必然没有它** ⇒ provision 在「读配置」阶段就 `exit 2`，
      `-JarFile <本地 jar>` 这条完全离线的路径根本走不到。
      症状在"本机"永远看不到（本机恰好有这个文件），所以只能靠**在临时目录里造一份
      "干净检出形状"的仓库**来证明修好了。

    断言分四组：
      ① 入库配置本身：config/paper.json 存在、字段齐全、sha256 是 64 位十六进制、
         且与 url 末段（PaperMC CDN 用指纹做对象名）一致
      ② git 忽略规则：config/paper.json 与 data/server/paper.json **不被忽略**；
         旧 data/server/.paper-url **被忽略**（它是"干净检出里必然没有"的那一类）
      ③ 解析优先级（scripts/lib/paper_config.ps1，真调用）：
         本地覆盖 > config/paper.json > 旧 .paper-url（带「已废弃」WARN）> 都没有 ⇒ Ok=$false（不抛）
         另含反向用例：坏 JSON 不许抛，只许降级到下一个来源
      ④ **端到端（真执行 provision.ps1，在临时"干净检出"里）**：
         · 有 config/paper.json + `-JarFile` ⇒ jar 以 sha256 校验后落到 data/server/server.jar，
           且退出码**不是** 2（以前这里恒为 2）
         · 什么配置都没有 + `-JarFile` ⇒ 仍然落地成功（只是不校验指纹），退出码不是 2
         · 反向对照：把 data/server/.paper-url 当唯一线索、**删掉两个 paper.json** 时，
           解析仍能工作但必须打「已废弃」——证明旧文件既不是必需、也没被悄悄丢掉

    安全边界：所有写操作都在系统临时目录里（`Join-Path $env:TEMP`），
    不动仓库的 data/、config/、.tools/；仓库里的 jar 只读（不复制整份，用临时自造的小样本）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tests/paper-config-regression.ps1

.NOTES
    退出码：0 = 全部通过；1 = 有用例失败（逐条 PASS/FAIL 已打印）。
    纯离线：不下载、不需要 docker、不需要 JDK、不需要 node。
#>
[CmdletBinding()]
param(
    # 只跑某一组（1..4），默认全跑
    [ValidateRange(1, 4)]
    [int]$Group = 0
)

$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$PaperLib = Join-Path $RepoRoot 'scripts/lib/paper_config.ps1'
. $PaperLib

$script:Pass = 0
$script:Fail = 0
function Check {
    param([string]$Name, [bool]$Condition, [string]$Detail = '')
    if ($Condition) {
        $script:Pass++
        Write-Host ('  PASS  ' + $Name + $(if ($Detail) { " —— $Detail" } else { '' })) -ForegroundColor Green
    }
    else {
        $script:Fail++
        Write-Host ('  FAIL  ' + $Name + $(if ($Detail) { " —— $Detail" } else { '' })) -ForegroundColor Red
    }
}
function Write-GroupHeader {
    param([string]$Title)
    Write-Host ''
    Write-Host ('=' * 78) -ForegroundColor DarkGray
    Write-Host $Title -ForegroundColor Cyan
    Write-Host ('=' * 78) -ForegroundColor DarkGray
}

function Get-FileSha256([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLower()
}

# 在临时目录里造一份「干净检出形状」的最小仓库：
#   scripts/provision.ps1、scripts/lib/*、config/paper.json、data/server/server.properties.example
# 只带**入库**的东西，不带 jar / server.properties / .tools —— 与真实干净检出同形。
function New-MiniRepo {
    param(
        [string]$Dir,
        [string]$PaperJsonText = $null,
        [string]$LegacyUrl = $null
    )
    if (Test-Path -LiteralPath $Dir) { Remove-Item -LiteralPath $Dir -Recurse -Force }
    New-Item -ItemType Directory -Path (Join-Path $Dir 'scripts/lib') -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $Dir 'config') -Force | Out-Null
    New-Item -ItemType Directory -Path (Join-Path $Dir 'data/server') -Force | Out-Null

    Copy-Item -LiteralPath (Join-Path $RepoRoot 'scripts/provision.ps1') -Destination (Join-Path $Dir 'scripts/provision.ps1')
    Copy-Item -LiteralPath $PaperLib -Destination (Join-Path $Dir 'scripts/lib/paper_config.ps1')
    Copy-Item -LiteralPath (Join-Path $RepoRoot 'config/network.json') -Destination (Join-Path $Dir 'config/network.json') -ErrorAction SilentlyContinue
    # provision 在缺 server.properties 时会从 .example 生成；不 copy 会被判成"无法生成配置"（exit 2 的另一条路）
    Copy-Item -LiteralPath (Join-Path $RepoRoot 'data/server/server.properties.example') -Destination (Join-Path $Dir 'data/server/server.properties.example')

    # ★ [string] 类型参数的默认值是 '' 而不是 $null —— 必须判"非空"，否则会写出一个**空**配置文件，
    #   让"三来源全缺"的用例变成"config/paper.json 坏掉"的用例（跑出来是绿，但绿错了东西）。
    if ($PaperJsonText) {
        Set-Content -LiteralPath (Join-Path $Dir 'config/paper.json') -Value $PaperJsonText -Encoding UTF8
    }
    if ($LegacyUrl) {
        Set-Content -LiteralPath (Join-Path $Dir 'data/server/.paper-url') -Value $LegacyUrl -Encoding ASCII -NoNewline
    }
    return $Dir
}

$TmpRoot = Join-Path $env:TEMP ('paper-cfg-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $TmpRoot -Force | Out-Null

try {
    # ══════════════════════════════════════════════════════════
    # ① 入库配置本身
    # ══════════════════════════════════════════════════════════
    if ($Group -eq 0 -or $Group -eq 1) {
        Write-GroupHeader '① config/paper.json（入库真源）的字段与自洽性'

        $cfgPath = Join-Path $RepoRoot 'config/paper.json'
        Check '① config/paper.json 存在（入库）' (Test-Path -LiteralPath $cfgPath) $cfgPath

        $raw = ''
        $obj = $null
        if (Test-Path -LiteralPath $cfgPath) {
            $raw = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8
            try { $obj = $raw | ConvertFrom-Json } catch { }
        }
        Check '① config/paper.json 是合法 JSON' ($null -ne $obj)

        $need = @('minecraftVersion', 'build', 'version', 'fileName', 'url', 'sha256')
        foreach ($f in $need) {
            $v = Get-PaperProp $obj $f
            Check ("① 字段 $f 非空") ([bool]$v) $v
        }

        $url = Get-PaperProp $obj 'url'
        $sha = (Get-PaperProp $obj 'sha256').ToLower()
        $fileName = Get-PaperProp $obj 'fileName'

        Check '① url 是 https 地址' ($url -match '^https://') $url
        Check '① sha256 是 64 位十六进制' ($sha -match '^[0-9a-f]{64}$') $sha
        Check '① url 末段含同一 sha256（PaperMC CDN 用指纹做对象名）' ($url -like "*$sha*") $url
        $leaf = ''
        try { $leaf = [System.IO.Path]::GetFileName(([uri]$url).AbsolutePath) } catch { }
        Check '① fileName 与 url 末段一致' ($fileName -eq $leaf) ("fileName=$fileName leaf=$leaf")
        Check '① version 与 minecraftVersion/build 自洽' ((Get-PaperProp $obj 'version') -eq ((Get-PaperProp $obj 'minecraftVersion') + '-' + (Get-PaperProp $obj 'build'))) (Get-PaperProp $obj 'version')
    }

    # ══════════════════════════════════════════════════════════
    # ② git 忽略规则（"干净检出里到底有没有这个文件"的判据）
    # ══════════════════════════════════════════════════════════
    if ($Group -eq 0 -or $Group -eq 2) {
        Write-GroupHeader '② git 忽略规则：配置必须能被检出，旧文件必须仍是"检出里没有"'

        $hasGit = $false
        try { $hasGit = (Test-Path -LiteralPath (Join-Path $RepoRoot '.git')) -and [bool](Get-Command git -ErrorAction SilentlyContinue) } catch { }

        if (-not $hasGit) {
            Write-Host '  SKIP  这不是 git 检出（或没有 git），② 组跳过' -ForegroundColor Yellow
        }
        else {
            # git check-ignore -q：退出码 0 = 该路径**会被忽略**；1 = 不会被忽略。
            # ★ 必须用 -q：-v 在"命中否定规则"时也会打印并返回 0，容易看成"被忽略"（假红/假绿）。
            function Get-Ignored([string]$Rel) {
                $prev = $ErrorActionPreference
                $ErrorActionPreference = 'Continue'
                try {
                    Push-Location $RepoRoot
                    try { & git check-ignore -q $Rel 2>&1 | Out-Null; return ($LASTEXITCODE -eq 0) }
                    finally { Pop-Location }
                }
                finally { $ErrorActionPreference = $prev }
            }

            Check '② config/paper.json 不被忽略（干净检出会带上它）' (-not (Get-Ignored 'config/paper.json'))
            Check '② data/server/paper.json 不被忽略（可入库的本地覆盖）' (-not (Get-Ignored 'data/server/paper.json'))
            Check '② data/server/.paper-url 仍被忽略（旧文件本就"检出里没有"，不能当必需）' (Get-Ignored 'data/server/.paper-url')
            Check '② data/server/server.jar 仍被忽略（二进制不入库）' (Get-Ignored 'data/server/server.jar')
        }
    }

    # ══════════════════════════════════════════════════════════
    # ③ 解析优先级（真调用 paper_config.ps1）
    # ══════════════════════════════════════════════════════════
    if ($Group -eq 0 -or $Group -eq 3) {
        Write-GroupHeader '③ 解析优先级与降级（scripts/lib/paper_config.ps1）'

        $fakeSha = ('a' * 64)
        $fakeSha2 = ('b' * 64)
        $jsonA = @"
{
  "schemaVersion": 1,
  "minecraftVersion": "9.9.9",
  "build": 7,
  "version": "9.9.9-7",
  "fileName": "paper-9.9.9-7.jar",
  "url": "https://example.invalid/v1/objects/$fakeSha/paper-9.9.9-7.jar",
  "sha256": "$fakeSha"
}
"@
        $jsonB = $jsonA.Replace($fakeSha, $fakeSha2).Replace('9.9.9', '8.8.8').Replace('-7', '-8')

        # ③-1 只有 config/paper.json
        $r1 = New-MiniRepo -Dir (Join-Path $TmpRoot 'only-config') -PaperJsonText $jsonA
        $c1 = Get-PaperConfig -Root $r1
        Check '③-1 只有 config/paper.json ⇒ Ok' ($c1.Ok) $c1.Reason
        Check '③-1 来源报的是 config/paper.json' ($c1.Source -like '*config/paper.json*') $c1.Source
        Check '③-1 sha256 读对了' ($c1.Sha256 -eq $fakeSha) $c1.Sha256
        Check '③-1 版本读对了' ($c1.Version -eq '9.9.9-7') $c1.Version

        # ③-2 data/server/paper.json 优先于 config/paper.json（本地覆盖）
        $r2 = New-MiniRepo -Dir (Join-Path $TmpRoot 'override') -PaperJsonText $jsonA
        Set-Content -LiteralPath (Join-Path $r2 'data/server/paper.json') -Value $jsonB -Encoding UTF8
        $c2 = Get-PaperConfig -Root $r2
        Check '③-2 data/server/paper.json 覆盖 config/paper.json' ($c2.Ok -and $c2.Sha256 -eq $fakeSha2) ("Source=" + $c2.Source)
        Check '③-2 来源报的是本地覆盖' ($c2.Source -like '*data/server/paper.json*') $c2.Source

        # ③-3 只有旧 .paper-url ⇒ 兼容但仍可用，且必须打「已废弃」
        $legacyUrl = "https://example.invalid/v1/objects/$fakeSha/paper-9.9.9-7.jar"
        $r3 = New-MiniRepo -Dir (Join-Path $TmpRoot 'legacy') -LegacyUrl $legacyUrl
        $c3 = Get-PaperConfig -Root $r3
        Check '③-3 只有旧 .paper-url ⇒ 仍能解析（兼容）' ($c3.Ok) $c3.Reason
        Check '③-3 能从 URL 末段推出 sha256' ($c3.Sha256 -eq $fakeSha) $c3.Sha256
        Check '③-3 打了「已废弃」警告' ((($c3.Warnings -join ' ') -like '*已废弃*')) (($c3.Warnings -join ' | '))

        # ③-4 什么都没有 ⇒ Ok=$false、不抛、Reason 说清三条路
        $r4 = New-MiniRepo -Dir (Join-Path $TmpRoot 'none')
        $threw = $false
        $c4 = $null
        try { $c4 = Get-PaperConfig -Root $r4 } catch { $threw = $true }
        Check '③-4 三来源全缺 ⇒ 不抛异常' (-not $threw)
        Check '③-4 三来源全缺 ⇒ Ok=$false 且 Reason 列出三个候选' ((-not $c4.Ok) -and ($c4.Reason -like '*paper.json*') -and ($c4.Reason -like '*.paper-url*')) $c4.Reason

        # ③-5 反向用例：坏 JSON 不许抛，要降级到下一个来源（这里没有下一个 ⇒ Ok=$false）
        $r5 = New-MiniRepo -Dir (Join-Path $TmpRoot 'broken-json') -PaperJsonText '{ this is not json '
        $threw5 = $false
        $c5 = $null
        try { $c5 = Get-PaperConfig -Root $r5 } catch { $threw5 = $true }
        Check '③-5 坏 JSON ⇒ 不抛异常' (-not $threw5)
        Check '③-5 坏 JSON ⇒ Ok=$false（不假装成功）' ((-not $c5.Ok)) $c5.Reason

        # ③-6 坏 JSON + 旧文件 ⇒ 降级到旧文件（不因为一个坏文件就整体失败）
        $r6 = New-MiniRepo -Dir (Join-Path $TmpRoot 'broken-json-legacy') -PaperJsonText '{ nope ' -LegacyUrl $legacyUrl
        $c6 = Get-PaperConfig -Root $r6
        Check '③-6 坏 JSON + 旧 .paper-url ⇒ 降级成功' ($c6.Ok -and $c6.Sha256 -eq $fakeSha) $c6.Reason
    }

    # ══════════════════════════════════════════════════════════
    # ④ 端到端：真执行 provision.ps1（在临时"干净检出"里）
    #    —— 这一组就是"以前恒 exit 2、现在能走完离线路径"的证明
    # ══════════════════════════════════════════════════════════
    if ($Group -eq 0 -or $Group -eq 4) {
        Write-GroupHeader '④ 端到端：临时干净检出里真跑 provision.ps1 -JarFile（离线）'

        $ps = (Get-Process -Id $PID).Path
        if (-not $ps) { $ps = 'powershell.exe' }

        function Invoke-Provision {
            param([string]$RepoDir, [string[]]$ExtraArgs)
            $prev = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                $out = & $ps -NoProfile -ExecutionPolicy Bypass -File (Join-Path $RepoDir 'scripts/provision.ps1') @ExtraArgs 2>&1
                $code = $LASTEXITCODE
            }
            finally { $ErrorActionPreference = $prev }
            return @{ Text = (($out | ForEach-Object { "$_" }) -join "`n"); Code = $code }
        }

        # 造一个"假 jar"：内容任意，sha256 由本测自己算，写进 fixture 的 paper.json
        $dummyJar = Join-Path $TmpRoot 'paper-9.9.9-7.jar'
        $dummyBytes = New-Object byte[] 2048
        (New-Object System.Random 42).NextBytes($dummyBytes)
        [System.IO.File]::WriteAllBytes($dummyJar, $dummyBytes)
        $dummySha = Get-FileSha256 $dummyJar
        $dummyJson = @"
{
  "schemaVersion": 1,
  "minecraftVersion": "9.9.9",
  "build": 7,
  "version": "9.9.9-7",
  "fileName": "paper-9.9.9-7.jar",
  "url": "https://example.invalid/v1/objects/$dummySha/paper-9.9.9-7.jar",
  "sha256": "$dummySha"
}
"@

        # ④-1 有 config/paper.json + -JarFile ⇒ 校验并落地，退出码不是 2
        $e1 = New-MiniRepo -Dir (Join-Path $TmpRoot 'e2e-with-config') -PaperJsonText $dummyJson
        $res1 = Invoke-Provision -RepoDir $e1 -ExtraArgs @('-JarFile', $dummyJar, '-SkipJdk')
        $jar1 = Join-Path $e1 'data/server/server.jar'
        Check '④-1 退出码不是 2（配置读取阶段不再一刀切退出）' ($res1.Code -ne 2) ("exit=" + $res1.Code)
        Check '④-1 输出了「已从本地拷入」（走完离线供给路径）' ($res1.Text -like '*已从本地拷入*') ''
        Check '④-1 jar 真的落地到 data/server/server.jar' (Test-Path -LiteralPath $jar1) $jar1
        if (Test-Path -LiteralPath $jar1) {
            Check '④-1 落地 jar 的 sha256 与配置一致' ((Get-FileSha256 $jar1) -eq $dummySha) $dummySha
        }
        Check '④-1 没有去读旧 .paper-url 当唯一线索（输出里没有"缺少 … .paper-url"）' (-not ($res1.Text -like '*缺少*paper-url*')) ''

        # ④-2 什么配置都没有 + -JarFile ⇒ 也必须落地（不下载、不因缺配置而失败）
        $e2 = New-MiniRepo -Dir (Join-Path $TmpRoot 'e2e-no-config')
        $res2 = Invoke-Provision -RepoDir $e2 -ExtraArgs @('-JarFile', $dummyJar, '-SkipJdk')
        $jar2 = Join-Path $e2 'data/server/server.jar'
        Check '④-2 没有任何配置 + -JarFile ⇒ 退出码不是 2' ($res2.Code -ne 2) ("exit=" + $res2.Code)
        Check '④-2 没有任何配置 + -JarFile ⇒ jar 仍然落地（只是不校验指纹）' (Test-Path -LiteralPath $jar2) $jar2
        Check '④-2 明确说了「无法校验指纹」而不是假装校验过' ($res2.Text -like '*没有可用的 sha256*' -or $res2.Text -like '*不做指纹校验*') ''

        # ④-3 反向对照：旧 .paper-url 存在、两个 paper.json 都不存在 ⇒ 兼容路径仍工作且有废弃警告
        $e3 = New-MiniRepo -Dir (Join-Path $TmpRoot 'e2e-legacy-only') -LegacyUrl ("https://example.invalid/v1/objects/$dummySha/paper-9.9.9-7.jar")
        $res3 = Invoke-Provision -RepoDir $e3 -ExtraArgs @('-JarFile', $dummyJar, '-SkipJdk')
        Check '④-3 旧 .paper-url 单靠一份也能供给（兼容）' ((Test-Path -LiteralPath (Join-Path $e3 'data/server/server.jar')) -and $res3.Code -ne 2) ("exit=" + $res3.Code)
        Check '④-3 输出里打了「已废弃」警告' ($res3.Text -like '*已废弃*') ''

        # ④-4 反向对照（回到缺陷本体）：既无配置又无 -JarFile ⇒ 必须明确失败，且要说清两条修法
        $e4 = New-MiniRepo -Dir (Join-Path $TmpRoot 'e2e-nothing')
        $res4 = Invoke-Provision -RepoDir $e4 -ExtraArgs @('-SkipJdk')
        Check '④-4 既无配置又无 -JarFile ⇒ 退出码 2（明确的环境错误）' ($res4.Code -eq 2) ("exit=" + $res4.Code)
        Check '④-4 报错同时给出「恢复 config/paper.json」和「-JarFile」两条修法' (($res4.Text -like '*config/paper.json*') -and ($res4.Text -like '*-JarFile*')) ''
    }
}
finally {
    # 临时目录一律清掉（含可能被 junction/只读属性绊住的删除）
    try { Remove-Item -LiteralPath $TmpRoot -Recurse -Force -ErrorAction SilentlyContinue } catch { }
}

Write-Host ''
Write-Host ('=' * 78) -ForegroundColor DarkGray
if ($script:Fail -eq 0) {
    Write-Host ("全部通过：{0}/{0} 条断言" -f $script:Pass) -ForegroundColor Green
    Write-Host ''
    exit 0
}
Write-Host ("失败：{0} 条通过，{1} 条失败" -f $script:Pass, $script:Fail) -ForegroundColor Red
Write-Host ''
exit 1

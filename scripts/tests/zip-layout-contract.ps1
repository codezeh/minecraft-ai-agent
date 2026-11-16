<#
.SYNOPSIS
    配置包（server-config.zip）**包内路径契约**的回归 —— 离线可跑，全部是真解压，不读源码文本。

.DESCRIPTION
    这个回归为什么存在（R8 #3）：
      `backup-world.ps1` 把条目写成 `<Leaf>/<rel>`，于是 server-config.zip 里是
        server-config/server/server.properties、server-config/config/backup.json
      而 `restore-drill.ps1` 原来直接 `ExtractToDirectory($zip, $drillRoot)`（不剥前缀）：
        文件落到 drill/server-config/server/... ；演练读的是 drill/server/server.properties
        —— 读到的**永远是它自己合成的最小配置**，备份里的配置从未被使用。
      更糟的是 Test-Path 对该路径恒为真，于是"来源=备份"那条断言被静默骗成 PASS。
    所以这里断言的不是"文件存在"，而是**内容**：
      · 造一份带**非默认值**的原始 server.properties（white-list / view-distance / difficulty / motd 全非默认）
      · 目标目录里先放一份"演练合成基线"（view-distance=4、motd=restore-drill）
      · 真解压之后，落盘内容必须等于**包里那份**（逐字节 SHA256 相等），不是合成基线
      · 不许出现 drill/server-config/（前缀没剥的错位目录）

    用例：
      ①  契约单元：Get-ZipEntryTargetPath 的判别表（剥/不剥、越界、穿越、目录条目）
      ②  新包（带 Leaf 前缀）：4 个条目全部剥离 + 落位 + 内容来自包（非默认值）
      ③  旧包（不带 Leaf 前缀）：原样保留、不抛、内容同样来自包
      ④  恶意条目：`..` 与绝对路径必须被跳过，且绝不写到目标根之外
      ⑤  真实备份 zip（存在时）：只读打开、真解压、落盘内容与包内条目逐字节相同
      ⑥  **反向用例（回退即红）**：照旧行为直接 ExtractToDirectory 到根（不剥前缀），
          必须复现"错位目录 + 读到合成基线" ⇒ 证明 ②③⑤ 的断言在实现被改回旧写法时会变红

    安全边界：只在系统临时目录里建样本与解压，不碰 server/、config/、backups/（真实包只读）。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\tests\zip-layout-contract.ps1

.NOTES
    退出码：0 = 全部通过；1 = 有用例失败（会指出是哪条）。
#>
[CmdletBinding()]
param(
    [string]$RealZip
)

$ErrorActionPreference = 'Stop'

$scriptsDir = Split-Path -Parent $PSScriptRoot
$root = Split-Path -Parent $scriptsDir
# 被测的真实实现（唯一一份）：写侧 backup-world.ps1 与恢复侧 restore-drill.ps1 共用
. (Join-Path $scriptsDir 'lib\zip_layout.ps1')

$script:pass = 0
$script:fail = 0
$script:skips = New-Object System.Collections.Generic.List[string]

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

function Get-BytesSha([byte[]]$Bytes) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return ([System.BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-', '') }
    finally { $sha.Dispose() }
}

function New-FixtureZip {
    <#
    .SYNOPSIS
        造一个最小 zip（真 zip，不是文本）。$Pairs 是 @( @{Name='server-config/server/x'; Text='...'} , ... )
    #>
    param([string]$Path, [object[]]$Pairs)
    Add-Type -AssemblyName System.IO.Compression -ErrorAction SilentlyContinue
    Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
    $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Create, [System.IO.FileAccess]::ReadWrite)
    $zip = $null
    try {
        $zip = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Create, $true)
        foreach ($p in $Pairs) {
            $entry = $zip.CreateEntry($p.Name)
            $s = $entry.Open()
            try {
                $bytes = [System.Text.Encoding]::UTF8.GetBytes($p.Text)
                $s.Write($bytes, 0, $bytes.Length)
            } finally { $s.Dispose() }
        }
    } finally {
        if ($zip) { $zip.Dispose() }
        $fs.Dispose()
    }
}

# 「演练合成基线」——restore-drill 起服前自己写的那份最小配置
$synthProps = @(
    'server-port=25567',
    'server-ip=127.0.0.1',
    'enable-rcon=true',
    'level-name=world',
    'max-players=1',
    'view-distance=4',
    'motd=restore-drill'
) -join "`r`n"

# 「原始服务器的配置」——故意全部用**非默认值**，否则断言证明不了"用的是备份那份"
$token = 'zip-contract-' + [guid]::NewGuid().ToString('n').Substring(0, 8)
$realProps = @(
    '# 原始服务器的配置（夹具）',
    'level-name=world',
    'server-port=25565',
    'white-list=true',
    'enforce-whitelist=true',
    'view-distance=12',
    'simulation-distance=10',
    'difficulty=hard',
    'spawn-monsters=false',
    "motd=$token"
) -join "`r`n"

$realBackupJson = '{"token":"' + $token + '","retain":31}'

$tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('ziplayout-' + [guid]::NewGuid().ToString('n').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tmpRoot | Out-Null

try {
    Write-Host '==> ① 契约单元：Get-ZipEntryTargetPath 判别表' -ForegroundColor Cyan
    $cases = @(
        @{ Entry = 'server-config/server/server.properties'; Leaf = 'server-config'; Rel = 'server/server.properties'; Stripped = $true },
        @{ Entry = 'server-config/config/backup.json'; Leaf = 'server-config'; Rel = 'config/backup.json'; Stripped = $true },
        @{ Entry = 'server-config/server/config/paper-global.yml'; Leaf = 'server-config'; Rel = 'server/config/paper-global.yml'; Stripped = $true },
        @{ Entry = 'server-config/server-config/x.yml'; Leaf = 'server-config'; Rel = 'server-config/x.yml'; Stripped = $true },   # 只剥第一段
        @{ Entry = 'server/server.properties'; Leaf = 'server-config'; Rel = 'server/server.properties'; Stripped = $false },     # 旧包
        @{ Entry = 'config/backup.json'; Leaf = 'server-config'; Rel = 'config/backup.json'; Stripped = $false },                 # 旧包
        @{ Entry = 'world/region/r.0.0.mca'; Leaf = 'world'; Rel = 'region/r.0.0.mca'; Stripped = $true },
        @{ Entry = 'plugins/CoreProtect/config.yml'; Leaf = 'plugins'; Rel = 'CoreProtect/config.yml'; Stripped = $true }
    )
    $caseBad = New-Object System.Collections.Generic.List[string]
    foreach ($c in $cases) {
        $t = Get-ZipEntryTargetPath -EntryName $c.Entry -Leaf $c.Leaf
        if ($t.Rel -ne $c.Rel -or $t.Stripped -ne $c.Stripped) {
            $caseBad.Add("$($c.Entry) → Rel=$($t.Rel)/Stripped=$($t.Stripped)（期望 $($c.Rel)/$($c.Stripped)）")
        }
    }
    Assert-That '契约判别表（剥/不剥、只剥第一段）' ($caseBad.Count -eq 0) ($caseBad -join '; ')

    $unsafe = @('server-config/../evil.txt', 'server-config/..\..\evil2.txt', '/etc/passwd', 'C:\Windows\evil.txt', 'server-config/')
    $unsafeBad = New-Object System.Collections.Generic.List[string]
    foreach ($u in $unsafe) {
        $t = Get-ZipEntryTargetPath -EntryName $u -Leaf 'server-config'
        if ($null -ne $t.Rel) { $unsafeBad.Add("$u → $($t.Rel)") }
    }
    Assert-That '越界/穿越/目录条目一律不落盘' ($unsafeBad.Count -eq 0) ($unsafeBad -join '; ')

    Write-Host '==> ② 新包（带 Leaf 前缀）：真解压 + 非默认值内容' -ForegroundColor Cyan
    $newZip = Join-Path $tmpRoot 'server-config.zip'
    New-FixtureZip -Path $newZip -Pairs @(
        @{ Name = 'server-config/server/server.properties'; Text = $realProps },
        @{ Name = 'server-config/server/bukkit.yml'; Text = "settings:`r`n  allow-end: false" },
        @{ Name = 'server-config/server/config/paper-global.yml'; Text = "proxies:`r`n  velocity: off" },
        @{ Name = 'server-config/config/backup.json'; Text = $realBackupJson }
    )
    $destNew = Join-Path $tmpRoot 'drill-new'
    New-Item -ItemType Directory -Force -Path (Join-Path $destNew 'server') | Out-Null
    # 先放"演练合成基线"，模拟 restore-drill 起服前的预生成
    Set-Content -LiteralPath (Join-Path $destNew 'server\server.properties') -Value $synthProps -Encoding ASCII
    $synthSha = (Get-FileHash -LiteralPath (Join-Path $destNew 'server\server.properties') -Algorithm SHA256).Hash

    $repNew = Expand-ZipComponent -ZipPath $newZip -DestRoot $destNew -Leaf 'server-config'
    Assert-That '解压报告：4 个文件、全部剥离 Leaf 前缀' `
    ($repNew.FileCount -eq 4 -and $repNew.StrippedCount -eq 4 -and $repNew.LegacyCount -eq 0 -and $repNew.SkippedCount -eq 0) `
        "files=$($repNew.FileCount) stripped=$($repNew.StrippedCount) legacy=$($repNew.LegacyCount) skip=$($repNew.SkippedCount)"

    $landedProps = Join-Path $destNew 'server\server.properties'
    $landedSha = if (Test-Path -LiteralPath $landedProps) { (Get-FileHash -LiteralPath $landedProps -Algorithm SHA256).Hash } else { $null }
    Assert-That 'server-config/server/server.properties → <drill>/server/server.properties' ($null -ne $landedSha) $landedProps
    Assert-That '落盘内容 != 合成的基线（备份真的覆盖了它）' ($landedSha -and $landedSha -ne $synthSha) "组合成=$($synthSha.Substring(0,12)) 实落=$($landedSha.Substring(0,12))"

    $landedText = if ($landedSha) { Get-Content -LiteralPath $landedProps -Raw } else { '' }
    Assert-That '内容带非默认 white-list=true' ([bool]($landedText -match '(?m)^white-list=true\s*$'))
    Assert-That '内容带非默认 view-distance=12（基线是 4）' ([bool]($landedText -match '(?m)^view-distance=12\s*$'))
    Assert-That '内容带非默认 difficulty=hard' ([bool]($landedText -match '(?m)^difficulty=hard\s*$'))
    Assert-That "内容带夹具标记 motd=$token" ([bool]($landedText -match "(?m)^motd=$([regex]::Escape($token))\s*$"))
    Assert-That '不再含合成基线的 motd=restore-drill' (-not ($landedText -match '(?m)^motd=restore-drill\s*$'))

    $landedJson = Join-Path $destNew 'config\backup.json'
    Assert-That 'server-config/config/backup.json → <drill>/config/backup.json' (Test-Path -LiteralPath $landedJson) $landedJson
    Assert-That 'config/backup.json 内容来自包（含夹具 token）' `
    ((Test-Path -LiteralPath $landedJson) -and ((Get-Content -LiteralPath $landedJson -Raw) -match [regex]::Escape($token)))
    Assert-That 'server-config/server/config/paper-global.yml → <drill>/server/config/' `
    (Test-Path -LiteralPath (Join-Path $destNew 'server\config\paper-global.yml'))
    Assert-That '没有错位目录 <drill>/server-config/' (-not (Test-Path -LiteralPath (Join-Path $destNew 'server-config')))
    Assert-That '覆盖已存在文件被计数（Overwritten=1）' ($repNew.Overwritten -eq 1) "overwritten=$($repNew.Overwritten)"

    # 断言 15 的判据函数（restore-drill 用的就是这一个）：必须在解压刚完成时取快照
    $factsNew = Get-ServerConfigPackFacts -Report $repNew -ZipPath $newZip -DrillRoot $destNew
    Assert-That '契约事实：ZipPropsSha == 落盘 SHA256（断言 15 的判据）' `
    ([bool]($factsNew.ZipPropsEntry -and $factsNew.ZipPropsSha -and $factsNew.ZipPropsSha -eq $factsNew.LandedPropsSha)) `
        "zip=$($factsNew.ZipPropsSha) 落盘=$($factsNew.LandedPropsSha)"
    Assert-That '契约事实：没有错位目录' (-not $factsNew.MisplacedLeafDir)
    Assert-That '契约事实：落盘内容不是合成基线' ([bool]($factsNew.LandedPropsSha -ne $synthSha))

    # 断言 15 的判据函数（restore-drill 直接调它）：新包必须判 PASS
    $judgeNew = Test-ServerConfigPackContract -Facts $factsNew
    Assert-That '判据（断言 15）：新包 PASS' $judgeNew.Ok $judgeNew.Detail

    Write-Host '==> ③ 旧包（不带 Leaf 前缀）：原样保留、不抛、内容同样来自包' -ForegroundColor Cyan
    $oldZip = Join-Path $tmpRoot 'server-config-old.zip'
    $oldToken = $token + '-old'
    New-FixtureZip -Path $oldZip -Pairs @(
        @{ Name = 'server/server.properties'; Text = ($realProps -replace [regex]::Escape($token), $oldToken -replace 'view-distance=12', 'view-distance=9') },
        @{ Name = 'config/backup.json'; Text = ('{"token":"' + $oldToken + '"}') },
        @{ Name = 'server/eula.txt'; Text = 'eula=true' }
    )
    $destOld = Join-Path $tmpRoot 'drill-old'
    New-Item -ItemType Directory -Force -Path (Join-Path $destOld 'server') | Out-Null
    Set-Content -LiteralPath (Join-Path $destOld 'server\server.properties') -Value $synthProps -Encoding ASCII

    $oldThrew = $false
    $repOld = $null
    try { $repOld = Expand-ZipComponent -ZipPath $oldZip -DestRoot $destOld -Leaf 'server-config' }
    catch { $oldThrew = $true; Write-Host "    旧包解压抛异常：$($_.Exception.Message)" -ForegroundColor Yellow }

    Assert-That '旧包（无 Leaf 前缀）解压不抛' (-not $oldThrew)
    if ($repOld) {
        Assert-That '旧包报告：3 个文件、一个都没剥、没有跳过' `
        ($repOld.FileCount -eq 3 -and $repOld.StrippedCount -eq 0 -and $repOld.LegacyCount -eq 3 -and $repOld.SkippedCount -eq 0) `
            "files=$($repOld.FileCount) stripped=$($repOld.StrippedCount) legacy=$($repOld.LegacyCount) skip=$($repOld.SkippedCount)"
        $oldLanded = Join-Path $destOld 'server\server.properties'
        $oldText = if (Test-Path -LiteralPath $oldLanded) { Get-Content -LiteralPath $oldLanded -Raw } else { '' }
        Assert-That '旧包内容同样来自包（view-distance=9 / 旧 token）' `
        ([bool](($oldText -match '(?m)^view-distance=9\s*$') -and ($oldText -match [regex]::Escape($oldToken))))
        Assert-That '旧包也不产生 <drill>/server-config/ 错位目录' (-not (Test-Path -LiteralPath (Join-Path $destOld 'server-config')))
        Assert-That '旧包 config/backup.json 正常落位' (Test-Path -LiteralPath (Join-Path $destOld 'config\backup.json'))
        # 旧包也必须判 PASS（兼容不是"能解压"而是"同样满足契约"）
        $judgeOld = Test-ServerConfigPackContract -Facts (Get-ServerConfigPackFacts -Report $repOld -ZipPath $oldZip -DrillRoot $destOld)
        Assert-That '判据（断言 15）：旧包（无 Leaf 前缀）同样 PASS' $judgeOld.Ok $judgeOld.Detail
    }

    Write-Host '==> ④ 恶意条目：越界跳过，绝不写到目标根之外' -ForegroundColor Cyan
    $evilZip = Join-Path $tmpRoot 'server-config-evil.zip'
    New-FixtureZip -Path $evilZip -Pairs @(
        @{ Name = 'server-config/server/server.properties'; Text = $realProps },
        @{ Name = 'server-config/../evil.txt'; Text = 'pwned' },
        @{ Name = '/etc/passwd'; Text = 'root:x:0:0' }
    )
    $destEvil = Join-Path $tmpRoot 'drill-evil'
    New-Item -ItemType Directory -Force -Path $destEvil | Out-Null
    $repEvil = Expand-ZipComponent -ZipPath $evilZip -DestRoot $destEvil -Leaf 'server-config'
    Assert-That '恶意条目被跳过并计数（2 条）' ($repEvil.SkippedCount -eq 2) "skip=$($repEvil.SkippedCount) files=$($repEvil.FileCount)"
    Assert-That '正常条目仍然落位' (Test-Path -LiteralPath (Join-Path $destEvil 'server\server.properties'))
    Assert-That '越界文件未写到 <drill> 的上一级' (-not (Test-Path -LiteralPath (Join-Path $tmpRoot 'evil.txt')))
    Assert-That '绝对路径条目未落盘' (-not (Test-Path -LiteralPath (Join-Path $destEvil 'etc/passwd')))

    Write-Host '==> ⑤ 真实备份 zip（只读 + 真解压 + 逐字节比对）' -ForegroundColor Cyan
    $real = $RealZip
    if (-not $real) {
        $cand = Get-ChildItem -LiteralPath (Join-Path $root 'data/backups') -Directory -Filter 'world-*' -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending |
            Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'server-config.zip') } |
            Select-Object -First 1
        if ($cand) { $real = Join-Path $cand.FullName 'server-config.zip' }
    }
    if (-not $real -or -not (Test-Path -LiteralPath $real)) {
        # 不拿造的样本冒充真实备份（R8 报告纪律）
        $script:skips.Add('真实备份不可得：跳过 ⑤（上面 ②③ 用的是造的夹具，不能顶替真实备份的结论）')
        Write-Host '     SKIP 真实备份不可得（backups/ 下没有含 server-config.zip 的 world-*）' -ForegroundColor Yellow
    } else {
        Write-Host "     使用真实备份：$real" -ForegroundColor DarkGray
        $contract = Test-ZipPathContract -ZipPath $real -Leaf 'server-config'
        Assert-That '真实包：所有条目都带 Leaf 前缀（无旧布局混入、无跳过）' `
        ($contract.FileCount -gt 0 -and $contract.LegacyCount -eq 0 -and $contract.SkippedCount -eq 0 -and $contract.StrippedCount -eq $contract.FileCount) `
            "files=$($contract.FileCount) stripped=$($contract.StrippedCount) legacy=$($contract.LegacyCount) skip=$($contract.SkippedCount)"

        $destReal = Join-Path $tmpRoot 'drill-real'
        New-Item -ItemType Directory -Force -Path (Join-Path $destReal 'server') | Out-Null
        Set-Content -LiteralPath (Join-Path $destReal 'server\server.properties') -Value $synthProps -Encoding ASCII
        $repReal = Expand-ZipComponent -ZipPath $real -DestRoot $destReal -Leaf 'server-config'

        $realPropsPath = Join-Path $destReal 'server\server.properties'
        Assert-That '真实包：server/server.properties 落到 <drill>/server/' (Test-Path -LiteralPath $realPropsPath) $realPropsPath
        Assert-That '真实包：没有 <drill>/server-config/ 错位目录' (-not (Test-Path -LiteralPath (Join-Path $destReal 'server-config')))
        Assert-That '真实包：至少还原出 5 个配置文件' ($repReal.FileCount -ge 5) "files=$($repReal.FileCount) bytes=$($repReal.Bytes)"

        # 逐字节：包内条目 vs 落盘文件（这才是"内容可读且是备份那份"的硬证据）
        $zip = [System.IO.Compression.ZipFile]::OpenRead($real)
        try {
            $hit = $null
            foreach ($en in $zip.Entries) {
                if ((Get-ZipEntryTargetPath -EntryName $en.FullName -Leaf 'server-config').Rel -eq 'server/server.properties') { $hit = $en; break }
            }
            Assert-That '真实包：存在 server/server.properties 条目' ($null -ne $hit) $(if ($hit) { $hit.FullName } else { '' })
            if ($hit) {
                $ms = New-Object System.IO.MemoryStream
                try {
                    $st = $hit.Open(); try { $st.CopyTo($ms) } finally { $st.Dispose() }
                    $zipSha = Get-BytesSha -Bytes $ms.ToArray()
                } finally { $ms.Dispose() }
                if (Test-Path -LiteralPath $realPropsPath) {
                    $landedSha = (Get-FileHash -LiteralPath $realPropsPath -Algorithm SHA256).Hash
                    Assert-That '真实包：落盘内容与包内条目逐字节相同' ($zipSha -eq $landedSha) "zip=$($zipSha.Substring(0,12)) 落盘=$($landedSha.Substring(0,12))"
                } else {
                    Assert-That '真实包：落盘内容与包内条目逐字节相同' $false '落盘文件不存在'
                }
            }
        } finally { $zip.Dispose() }

        if (Test-Path -LiteralPath $realPropsPath) {
            $realText = Get-Content -LiteralPath $realPropsPath -Raw
            $kv = @([regex]::Matches($realText, '(?m)^\s*[A-Za-z0-9._-]+\s*=')).Count
            Assert-That '真实包：server.properties 内容可读（键值行 ≥5）' ($kv -ge 5) "keys=$kv"
            Assert-That '真实包：内容里有 level-name=' ([bool]($realText -match '(?m)^\s*level-name\s*='))
        }
    }

    Write-Host '==> ⑥ 反向用例（回退即红）：照旧写法直接解到根，必须复现错位与"读到合成基线"' -ForegroundColor Cyan
    $destRegress = Join-Path $tmpRoot 'drill-regress'
    New-Item -ItemType Directory -Force -Path (Join-Path $destRegress 'server') | Out-Null
    Set-Content -LiteralPath (Join-Path $destRegress 'server\server.properties') -Value $synthProps -Encoding ASCII
    Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue
    # 旧实现的行为（R8 #3 修复前 restore-drill 就是这么写的）
    [System.IO.Compression.ZipFile]::ExtractToDirectory($newZip, $destRegress)
    $misplaced = Join-Path $destRegress 'server-config\server\server.properties'
    $regressText = Get-Content -LiteralPath (Join-Path $destRegress 'server\server.properties') -Raw
    Assert-That '反向：旧写法确实产生错位目录 <drill>/server-config/server/' (Test-Path -LiteralPath $misplaced) $misplaced
    Assert-That '反向：旧写法下 <drill>/server/server.properties 仍是合成基线（备份从未被用）' `
    ([bool]($regressText -match '(?m)^motd=restore-drill\s*$') -and -not ($regressText -match [regex]::Escape($token)))
    Assert-That '反向：旧写法下备份内容躺在错位目录里（诱饵）' `
    ((Test-Path -LiteralPath $misplaced) -and ((Get-Content -LiteralPath $misplaced -Raw) -match [regex]::Escape($token)))
    $factsRegress = Get-ServerConfigPackFacts -Report (Test-ZipPathContract -ZipPath $newZip -Leaf 'server-config') -ZipPath $newZip -DrillRoot $destRegress
    Assert-That '反向：契约事实判为"错位目录 + 内容不符"（断言 15 必然红）' `
    ([bool]($factsRegress.MisplacedLeafDir -and $factsRegress.ZipPropsSha -and $factsRegress.ZipPropsSha -ne $factsRegress.LandedPropsSha))
    $judgeRegress = Test-ServerConfigPackContract -Facts $factsRegress
    Assert-That '反向：判据（断言 15）在旧写法下 FAIL' (-not $judgeRegress.Ok) $judgeRegress.Detail
}
catch {
    $script:fail++
    Write-Host "FAIL  用例执行中断：$($_.Exception.Message)" -ForegroundColor Red
    Write-Host $_.ScriptStackTrace -ForegroundColor DarkGray
}
finally {
    Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
}

foreach ($s in $script:skips) { Write-Host "SKIP  $s" -ForegroundColor Yellow }

Write-Host ''
if ($script:fail -eq 0) {
    Write-Host "PASS  配置包路径契约回归：$($script:pass) 条断言全部通过（真解压）" -ForegroundColor Green
    exit 0
} else {
    Write-Host "FAIL  配置包路径契约回归：$($script:pass) 通过 / $($script:fail) 失败" -ForegroundColor Red
    exit 1
}

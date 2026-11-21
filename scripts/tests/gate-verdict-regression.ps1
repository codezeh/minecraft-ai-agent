#Requires -Version 5.1
<#
.SYNOPSIS
    正式验收门（scripts/release-gate.ps1）的离线回归：判定矩阵 + 子项退出码翻译 + 入口自洽性。

.DESCRIPTION
    这个回归为什么存在（t6 / P1）：
      验收门最危险的失败不是"少跑一项"，而是**把没测当成测过**。历史证据：release.ps1 全链路
      里 compose 烟测返回 2（未验证）只打一行 WARN 就继续，最后仍然打印「发布自检通过」。
      所以本测试的主攻方向不是"能不能跑通"，而是这几条：
        · 任一 FAIL ⇒ 整体 1；只有 UNVERIFIED ⇒ 整体 **2**（绝不为 0）；空集合 ⇒ 2
        · compose-smoke 的 2 必须翻译成 UNVERIFIED，不许翻译成 PASS
        · 入口脚本自己不能有第二条汇总规则（必须走 gate_verdict.ps1，且 exit 的是判定结果）
        · -SkipSmoke 必须记 UNVERIFIED（跳过 ≠ 通过）
        · 入口打印的结论必须与它自己的退出码一致（打印「可以发版」就只能是 0）

    分组：
      ① 判定矩阵（纯函数，真调用 gate_verdict.ps1）
      ② 子脚本退出码翻译（compat / verifyonly / composesmoke 三分支）
      ③ 反向断言（未验证 ≠ 通过）：任何"有 UNVERIFIED 且无 FAIL"的组合都必须 ExitCode=2
      ④ 入口静态自洽：三项检查都接线、-SkipSmoke 记 UNVERIFIED、exit 用判定结果、
         release.ps1 仍保留 -VerifyOnly（开发期快速检查行为不变）
      ⑤ 入口真跑一致性：退出码与打印结论一致；非 0 时绝不出现「可以发版」
      ⑥ 入口端到端（临时存根夹具）：真跑门，覆盖 0/1/2 三种出口 —— 含"故意让某子项
         失败 ⇒ 整体 1"与"只有未验证 ⇒ 整体 2"这两条真仓库里到不了的路径

    说明（诚实边界）：⑤ 只能断言"自洽"，不能断言"三项全绿" ——
      ① 依赖 node 去 spawn git，在**成员沙箱**里会被 EPERM 掐掉（与 e2e 起服同一根因），
      所以本机跑出来大概率是"组合锁 FAIL ⇒ 整体 1"。那是环境事实，不是本入口的缺陷；
      全绿记录必须在 node→spawn 可用的会话里产出（由队长会话留存）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tests/gate-verdict-regression.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tests/gate-verdict-regression.ps1 -Group 1

.NOTES
    退出码：0 = 全部通过；1 = 有用例失败。
#>
[CmdletBinding()]
param([ValidateRange(1, 6)][int]$Group = 0)

$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
. (Join-Path $RepoRoot 'scripts/lib/gate_verdict.ps1')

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

# ══════════════════════════════════════════════════════════
# ① 判定矩阵
# ══════════════════════════════════════════════════════════
if ($Group -eq 0 -or $Group -eq 1) {
    Write-GroupHeader '① 判定矩阵（gate_verdict.Get-GateVerdict）'

    $p = New-GateCheck -Name 'a' -Status 'PASS'
    $f = New-GateCheck -Name 'b' -Status 'FAIL'
    $u = New-GateCheck -Name 'c' -Status 'UNVERIFIED'

    $cases = @(
        @{ Name = '三条全 PASS ⇒ 0'; Checks = @($p, $p, $p); Exit = 0; Verdict = 'pass' },
        @{ Name = '一条 FAIL ⇒ 1'; Checks = @($p, $p, $f); Exit = 1; Verdict = 'fail' },
        @{ Name = '只有一条 UNVERIFIED ⇒ 2（不是 0）'; Checks = @($p, $p, $u); Exit = 2; Verdict = 'unverified' },
        @{ Name = 'FAIL + UNVERIFIED ⇒ 1（失败优先）'; Checks = @($f, $u); Exit = 1; Verdict = 'fail' },
        @{ Name = '两条 UNVERIFIED ⇒ 2'; Checks = @($u, $u); Exit = 2; Verdict = 'unverified' },
        @{ Name = '全 FAIL ⇒ 1'; Checks = @($f, $f, $f); Exit = 1; Verdict = 'fail' },
        @{ Name = '空集合 ⇒ 2（什么都没验，不算通过）'; Checks = @(); Exit = 2; Verdict = 'unverified' }
    )
    foreach ($c in $cases) {
        $v = Get-GateVerdict -Checks $c.Checks
        Check $c.Name (($v.ExitCode -eq $c.Exit) -and ($v.Verdict -eq $c.Verdict)) ("exit={0} verdict={1} headline={2}" -f $v.ExitCode, $v.Verdict, $v.Headline)
    }

    $vp = Get-GateVerdict -Checks @($p, $p, $p)
    Check '① 计数正确（3 项全 PASS ⇒ Pass=3）' ($vp.Counts.Pass -eq 3 -and $vp.Counts.Fail -eq 0 -and $vp.Counts.Unverified -eq 0) ("{0}" -f ($vp.Counts | ConvertTo-Json -Compress))
    $vu = Get-GateVerdict -Checks @($p, $u)
    Check '① 未达成的标题里明确写「未达成」' ($vu.Headline -like '*未达成*') $vu.Headline
    Check '① 未达成的标题里点明「未验证 ≠ 通过」' ($vu.Headline -like '*未验证 ≠ 通过*') ''
    $vf = Get-GateVerdict -Checks @($f)
    Check '① 失败的标题里写「未通过」' ($vf.Headline -like '*未通过*') $vf.Headline

    # 非法状态值必须被拦住（打错字不能变绿）
    $threw = $false
    try { $null = New-GateCheck -Name 'x' -Status 'PASSED' } catch { $threw = $true }
    Check '① 状态值拼错（PASSED）⇒ 抛异常，不静默当通过' $threw ''

    # ── 路径转换（透传给 compose-smoke 的 -DockerContextPath 用；纯函数）──
    Check '① wsl + Windows 路径 ⇒ /mnt/<盘>/…' ((ConvertTo-GateDockerPath -Path 'E:\我的世界ai\mindcraft' -DockerExe 'wsl -e sudo docker') -eq '/mnt/e/我的世界ai/mindcraft') (ConvertTo-GateDockerPath -Path 'E:\我的世界ai\mindcraft' -DockerExe 'wsl -e sudo docker')
    Check '① wsl + 正斜杠 Windows 路径 ⇒ 同样转换' ((ConvertTo-GateDockerPath -Path 'D:/repo/mindcraft' -DockerExe 'wsl -e sudo docker') -eq '/mnt/d/repo/mindcraft') ''
    Check '① wsl + 已是 /mnt/… ⇒ 原样（不二次转换）' ((ConvertTo-GateDockerPath -Path '/mnt/e/x' -DockerExe 'wsl -e sudo docker') -eq '/mnt/e/x') ''
    Check '① 非 wsl（本机 docker）⇒ 原样保留 Windows 路径' ((ConvertTo-GateDockerPath -Path 'E:\我的世界ai\mindcraft' -DockerExe 'docker') -eq 'E:\我的世界ai\mindcraft') ''
    Check '① 空路径 ⇒ 空（表示用默认值，不注入参数）' ((ConvertTo-GateDockerPath -Path '' -DockerExe 'wsl -e sudo docker') -eq '') ''
    Check '① wsl.exe 写法也认（wsl.exe -e docker）' ((ConvertTo-GateDockerPath -Path 'E:\a\b' -DockerExe 'wsl.exe -e docker') -eq '/mnt/e/a/b') ''
}

# ══════════════════════════════════════════════════════════
# ② 子脚本退出码翻译
# ══════════════════════════════════════════════════════════
if ($Group -eq 0 -or $Group -eq 2) {
    Write-GroupHeader '② 子脚本退出码 → PASS/FAIL/UNVERIFIED'

    Check '② compat 0 ⇒ PASS' ((ConvertFrom-ChildExitCode -Kind 'compat' -Code 0) -eq 'PASS')
    Check '② compat 1 ⇒ FAIL' ((ConvertFrom-ChildExitCode -Kind 'compat' -Code 1) -eq 'FAIL')
    Check '② verifyonly 0 ⇒ PASS' ((ConvertFrom-ChildExitCode -Kind 'verifyonly' -Code 0) -eq 'PASS')
    Check '② verifyonly 1 ⇒ FAIL' ((ConvertFrom-ChildExitCode -Kind 'verifyonly' -Code 1) -eq 'FAIL')
    Check '② composesmoke 0 ⇒ PASS' ((ConvertFrom-ChildExitCode -Kind 'composesmoke' -Code 0) -eq 'PASS')
    Check '② composesmoke 1 ⇒ FAIL' ((ConvertFrom-ChildExitCode -Kind 'composesmoke' -Code 1) -eq 'FAIL')
    Check '② composesmoke 2 ⇒ **UNVERIFIED**（不是 PASS）' ((ConvertFrom-ChildExitCode -Kind 'composesmoke' -Code 2) -eq 'UNVERIFIED')
    Check '② composesmoke 3（意外码）⇒ FAIL（不猜成通过）' ((ConvertFrom-ChildExitCode -Kind 'composesmoke' -Code 3) -eq 'FAIL')
    Check '② compat 2（意外码）⇒ FAIL' ((ConvertFrom-ChildExitCode -Kind 'compat' -Code 2) -eq 'FAIL')
}

# ══════════════════════════════════════════════════════════
# ③ 反向断言：未验证绝不为 0（穷举三位状态的所有组合）
# ══════════════════════════════════════════════════════════
if ($Group -eq 0 -or $Group -eq 3) {
    Write-GroupHeader '③ 反向断言：只要有「未验证」且无「失败」，整体必须为 2'

    $states = @('PASS', 'FAIL', 'UNVERIFIED')
    $bad = 0
    $combos = 0
    foreach ($a in $states) {
        foreach ($b in $states) {
            foreach ($c in $states) {
                $combos++
                $set = @(
                    (New-GateCheck -Name 'x1' -Status $a),
                    (New-GateCheck -Name 'x2' -Status $b),
                    (New-GateCheck -Name 'x3' -Status $c)
                )
                $v = Get-GateVerdict -Checks $set
                $hasFail = (@($set | Where-Object { $_.Status -eq 'FAIL' }).Count -gt 0)
                $hasUnv = (@($set | Where-Object { $_.Status -eq 'UNVERIFIED' }).Count -gt 0)
                $expected = if ($hasFail) { 1 } elseif ($hasUnv) { 2 } else { 0 }
                if ($v.ExitCode -ne $expected) { $bad++ }
                # 硬断言：任何含 UNVERIFIED 的组合都不许是 0
                if ($hasUnv -and $v.ExitCode -eq 0) { $bad++ }
            }
        }
    }
    Check ("③ 穷举 {0} 种组合，退出码全部符合规则且「含未验证绝不是 0」" -f $combos) ($bad -eq 0) ("违例 {0} 处" -f $bad)
}

# ══════════════════════════════════════════════════════════
# ④ 入口静态自洽（读源码文本 + AST 级简单断言）
# ══════════════════════════════════════════════════════════
if ($Group -eq 0 -or $Group -eq 4) {
    Write-GroupHeader '④ 入口静态自洽（scripts/release-gate.ps1）'

    $gatePath = Join-Path $RepoRoot 'scripts/release-gate.ps1'
    Check '④ 入口脚本存在' (Test-Path -LiteralPath $gatePath) $gatePath

    $src = ''
    if (Test-Path -LiteralPath $gatePath) { $src = Get-Content -LiteralPath $gatePath -Raw -Encoding UTF8 }
    $body = ($src -split "`r?`n" | Where-Object { $_ -notmatch '^\s*#' }) -join "`n"

    Check '④ 接线了 compat-lock.mjs --verify（第 ① 项）' ($body -match "compat-lock\.mjs" -and $body -match "'--verify'") ''
    Check '④ 接线了 release.ps1 -VerifyOnly（第 ② 项，判据不复制）' ($body -match "release\.ps1" -and $body -match "'-VerifyOnly'") ''
    Check '④ 接线了 compose-smoke.ps1（第 ③ 项）' ($body -match "compose-smoke\.ps1") ''
    Check '④ 三项都经 ConvertFrom-ChildExitCode 翻译（不各自猜）' ((($body | Select-String -Pattern 'ConvertFrom-ChildExitCode' -AllMatches).Matches.Count) -ge 3) ''
    Check '④ 汇总只用 Get-GateVerdict（没有第二条规则）' ($body -match 'Get-GateVerdict') ''
    Check '④ 退出码取自判定结果（不硬编码 exit 0）' ($body -match 'exit \$verdict\.ExitCode') ''
    Check '④ 没有无条件的 "exit 0"（会掩盖失败）' (-not ($body -match '(?m)^\s*exit 0\s*$')) ''
    Check '④ -SkipSmoke 记 UNVERIFIED（跳过 ≠ 通过）' ($body -match "\`$s3\s*=\s*'UNVERIFIED'") ''

    # 透传：三个参数都必须**真的**出现在给 compose-smoke 的实参里（参数被吃掉会造成假 UNVERIFIED）
    Check '④ 透传 -DockerExe 给 compose-smoke' ($body -match "\`$smokeArgs\s*=\s*@\('-DockerExe',\s*\`$DockerExe") ''
    Check '④ 透传 -ProbeExe 给 compose-smoke' ($body -match "'-ProbeExe',\s*\`$ProbeExe") ''
    Check '④ 透传 -DockerContextPath（且经 ConvertTo-GateDockerPath 转换）' (($body -match "'-DockerContextPath',\s*\`$ctxForwarded") -and ($body -match 'ConvertTo-GateDockerPath')) ''
    Check '④ 未指定 -DockerContextPath 时不注入该参数（默认行为不变）' ($body -match 'if \(\$DockerContextPath\)') ''

    # compose-smoke 那一侧必须真的接受并消费它（否则透传就是空转）
    $smokeSrc = Get-Content -LiteralPath (Join-Path $RepoRoot 'scripts/compose-smoke.ps1') -Raw -Encoding UTF8
    Check '④ compose-smoke 声明了 -DockerContextPath' ($smokeSrc -match '\[string\]\$DockerContextPath\s*=\s*''''') ''
    Check '④ compose-smoke 真的把它变成 --project-directory' ($smokeSrc -match "'--project-directory'") ''
    Check '④ compose-smoke 默认不注入（空 ⇒ $composeProjectDirArgs 为空）' ($smokeSrc -match '\$composeProjectDirArgs\s*=\s*@\(\)') ''

    # release.ps1 的开发期快速检查必须保持存在且行为不变（本入口不改它）
    $relPath = Join-Path $RepoRoot 'scripts/release.ps1'
    $relSrc = Get-Content -LiteralPath $relPath -Raw -Encoding UTF8
    Check '④ release.ps1 仍声明 -VerifyOnly（开发期快速检查保留）' ($relSrc -match '\[switch\]\$VerifyOnly') ''
    Check '④ release.ps1 在 -VerifyOnly 下仍跳过构建（行为不变）' ($relSrc -match '(?s)if \(\$VerifyOnly\) \{.{0,200}跳过 npm run build') ''
}

# ══════════════════════════════════════════════════════════
# ⑤ 入口真跑一致性：退出码 ↔ 打印结论 必须自洽
#     （本沙箱里 ① 大概率因 node→spawn EPERM 而 FAIL，那属环境事实；这里只断言"自洽"）
# ══════════════════════════════════════════════════════════
if ($Group -eq 0 -or $Group -eq 5) {
    Write-GroupHeader '⑤ 入口真跑一致性（退出码 ↔ 打印结论）'

    $ps = (Get-Process -Id $PID).Path
    if (-not $ps) { $ps = 'powershell.exe' }

    function Invoke-Gate {
        param([string[]]$ExtraArgs)
        $prev = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try {
            $out = & $ps -NoProfile -ExecutionPolicy Bypass -File (Join-Path $RepoRoot 'scripts/release-gate.ps1') @ExtraArgs 2>&1
            $code = $LASTEXITCODE
        }
        finally { $ErrorActionPreference = $prev }
        return @{ Text = (($out | ForEach-Object { "$_" }) -join "`n"); Code = [int]$code }
    }

    # ⑤-1 -SkipSmoke：烟测项必须是 UNVERIFIED；整体不许是 0；结论里不许出现「可以发版」
    $r1 = Invoke-Gate @('-SkipSmoke')
    Check '⑤-1 -SkipSmoke ⇒ 退出码 ∈ {1,2}（绝不是 0）' (($r1.Code -eq 1) -or ($r1.Code -eq 2)) ("exit=" + $r1.Code)
    Check '⑤-1 输出里烟测项标为 UNVERIFIED' ($r1.Text -match 'UNVERIFIED') ''
    Check '⑤-1 输出明确说「未验证 ≠ 通过」' ($r1.Text -like '*未验证 ≠ 通过*') ''
    Check '⑤-1 非 0 时绝不出现「可以发版」' (-not ($r1.Text -like '*可以发版*')) ''
    Check '⑤-1 退出码与结论一致（非 0 ⇒ 结论行不是"验收通过"）' (-not (($r1.Code -ne 0) -and ($r1.Text -like '*验收通过：*'))) ''

    # ⑤-2 默认全跑：退出码 ∈ {0,1,2}，且「0 ⇔ 结论说验收通过」
    $r2 = Invoke-Gate @()
    Check '⑤-2 默认跑 ⇒ 退出码 ∈ {0,1,2}' (@(0, 1, 2) -contains $r2.Code) ("exit=" + $r2.Code)
    Check '⑤-2 exit=0 当且仅当打印"验收通过"' (($r2.Code -eq 0) -eq ($r2.Text -like '*验收通过：*')) ("exit=" + $r2.Code)
    if ($r2.Code -ne 0) {
        Write-Host '        （本沙箱里这项非 0 属预期：compat-lock 需要 node 去 spawn git，成员沙箱 EPERM）' -ForegroundColor DarkGray
    }
}

# ══════════════════════════════════════════════════════════
# ⑥ 入口端到端（临时存根夹具）：真跑 release-gate.ps1，覆盖 0 / 1 / 2 三种出口
#    ★ 为什么需要夹具：真实仓库里 ① 需要 node→spawn git、② 需要产物与源码一致，
#      这两件事在成员沙箱/未提交状态下不可能同时成立，于是"整体 0"和"只有未验证⇒2"
#      两种出口在真仓库里跑不出来。夹具把三处**只替换成存根**，门本身的判定/打印/退出码
#      逻辑一行不改 —— 存根只存在于系统临时目录，不进仓库、不影响真实判据。
# ══════════════════════════════════════════════════════════
if ($Group -eq 0 -or $Group -eq 6) {
    Write-GroupHeader '⑥ 入口端到端（临时存根）：0=通过 / 1=子项失败 / 2=只有未验证'

    $tmp = Join-Path $env:TEMP ('gate-e2e-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
    try {
        New-Item -ItemType Directory -Path (Join-Path $tmp 'scripts/lib') -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path $RepoRoot 'scripts/release-gate.ps1') -Destination (Join-Path $tmp 'scripts/release-gate.ps1')
        Copy-Item -LiteralPath (Join-Path $RepoRoot 'scripts/lib/gate_verdict.ps1') -Destination (Join-Path $tmp 'scripts/lib/gate_verdict.ps1')

        # 存根一：compat-lock.mjs —— 由环境变量决定退出码
        Set-Content -LiteralPath (Join-Path $tmp 'scripts/compat-lock.mjs') `
            -Value 'process.exit(Number(process.env.STUB_COMPAT_CODE || 0))' -Encoding ASCII

        # 存根二：release.ps1（只接受 -VerifyOnly）
        # ★ 用 here-string 原样写，避免"字符串里拼 `n"这类转义把脚本写成语法错误
        #   （第一版就是这样：`n 被当成字面量，存根解析失败，于是无论设什么码都返回 1/0，
        #    测试自己会红 —— 这类"夹具坏了"必须靠断言暴露，不能靠肉眼看）。
        $verifyStub = @'
param([switch]$VerifyOnly)
exit [int]$env:STUB_VERIFY_CODE
'@
        Set-Content -LiteralPath (Join-Path $tmp 'scripts/release.ps1') -Value $verifyStub -Encoding UTF8

        # 存根三：compose-smoke.ps1 —— 参数表必须与真实脚本**同形**（门会透传那三个参数；
        #   参数表不对会直接报"未知参数"，这本身就是"透传是否真的发生"的旁证）
        $smokeStub = @'
param(
    [string]$DockerExe = 'docker',
    [string]$ProbeExe = 'curl',
    [string]$DockerContextPath = '',
    [string]$ProjectName = '',
    [string]$SmokeId = '',
    [int]$ReadyTimeoutSec = 180,
    [switch]$KeepOnFailure
)
Write-Output ("STUB smoke docker=" + $DockerExe + " probe=" + $ProbeExe + " ctx=" + $DockerContextPath)
exit [int]$env:STUB_SMOKE_CODE
'@
        Set-Content -LiteralPath (Join-Path $tmp 'scripts/compose-smoke.ps1') -Value $smokeStub -Encoding UTF8

        # 夹具自检：存根本身必须是合法 PowerShell，否则下面的断言会红得莫名其妙
        # （第一版就是存根解析失败却表现为"门判定错了"，害得先查门再查夹具）
        foreach ($stub in @('release.ps1', 'compose-smoke.ps1')) {
            $p = Join-Path $tmp ('scripts/' + $stub)
            $perr = $null
            $null = [System.Management.Automation.Language.Parser]::ParseFile($p, [ref]$null, [ref]$perr)
            Check ("⑥ 夹具存根合法：{0}" -f $stub) (-not ($perr -and $perr.Count)) ("语法错误 {0} 处" -f @($perr).Count)
        }

        $psExe = (Get-Process -Id $PID).Path
        if (-not $psExe) { $psExe = 'powershell.exe' }

        function Invoke-StubGate {
            param([int]$Compat, [int]$Verify, [int]$Smoke, [string[]]$Extra = @())
            $env:STUB_COMPAT_CODE = "$Compat"
            $env:STUB_VERIFY_CODE = "$Verify"
            $env:STUB_SMOKE_CODE = "$Smoke"
            $prev = $ErrorActionPreference
            $ErrorActionPreference = 'Continue'
            try {
                $out = & $psExe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $tmp 'scripts/release-gate.ps1') @Extra 2>&1
                $code = $LASTEXITCODE
            }
            finally { $ErrorActionPreference = $prev }
            return @{ Text = (($out | ForEach-Object { "$_" }) -join "`n"); Code = [int]$code }
        }

        # A) 三项全通过 ⇒ 0，且明确打印「验收通过 … 可以发版」
        $a = Invoke-StubGate -Compat 0 -Verify 0 -Smoke 0
        Check '⑥-A 三项全绿 ⇒ 退出码 0' ($a.Code -eq 0) ("exit=" + $a.Code)
        Check '⑥-A 打印「验收通过」且提到"可以发版"' (($a.Text -like '*验收通过*') -and ($a.Text -like '*可以发版*')) ''

        # B) ① 子项失败 ⇒ 1（这就是"故意破坏某子项导致整体失败"）
        $b = Invoke-StubGate -Compat 1 -Verify 0 -Smoke 0
        Check '⑥-B 组合锁失败 ⇒ 整体 1（失败压过其它项）' ($b.Code -eq 1) ("exit=" + $b.Code)
        Check '⑥-B 打印「验收未通过」' ($b.Text -like '*验收未通过*') ''

        # C) ② 子项失败 ⇒ 1
        $c = Invoke-StubGate -Compat 0 -Verify 1 -Smoke 0
        Check '⑥-C 产物↔清单失败 ⇒ 整体 1' ($c.Code -eq 1) ("exit=" + $c.Code)

        # D) 只有 ③ 未验证 ⇒ 2（绝不是 0，也绝不说"可以发版"）
        $d = Invoke-StubGate -Compat 0 -Verify 0 -Smoke 2
        Check '⑥-D 只有烟测未验证 ⇒ 整体 2（不是 0）' ($d.Code -eq 2) ("exit=" + $d.Code)
        Check '⑥-D 打印「未达成」并点明「未验证 ≠ 通过」' (($d.Text -like '*未达成*') -and ($d.Text -like '*未验证 ≠ 通过*')) ''
        Check '⑥-D 绝不出现「可以发版」' (-not ($d.Text -like '*可以发版*')) ''

        # E) ③ 真失败（1）⇒ 1，而不是 2
        $e = Invoke-StubGate -Compat 0 -Verify 0 -Smoke 1
        Check '⑥-E 烟测真失败(1) ⇒ 整体 1（与"未验证 2"区分开）' ($e.Code -eq 1) ("exit=" + $e.Code)

        # F) 透传真的发生了：门把 -DockerExe/-ProbeExe/-DockerContextPath 传到了子脚本
        $f = Invoke-StubGate -Compat 0 -Verify 0 -Smoke 0 -Extra @('-DockerExe', 'wsl -e sudo docker', '-ProbeExe', 'wsl -e curl', '-DockerContextPath', 'E:\myrepo\mindcraft')
        Check '⑥-F 三个参数真的透传到 compose-smoke' (($f.Text -match 'STUB smoke docker=wsl -e sudo docker') -and ($f.Text -match 'probe=wsl -e curl') -and ($f.Text -match 'ctx=/mnt/e/myrepo/mindcraft')) ("exit=" + $f.Code)
        Check '⑥-F 透传参数不影响判定（仍 0）' ($f.Code -eq 0) ("exit=" + $f.Code)
    }
    finally {
        Remove-Item Env:\STUB_COMPAT_CODE, Env:\STUB_VERIFY_CODE, Env:\STUB_SMOKE_CODE -ErrorAction SilentlyContinue
        try { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    }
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

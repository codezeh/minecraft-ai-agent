# ============================================================================
# gate_verdict.ps1 —— 「验收门」的判定**纯逻辑**（唯一实现，可离线单测）
#
# 为什么单独抽出来（t6 / P1）：
#   正式验收门要同时跑 ①双仓组合锁 ②产物↔清单 ③compose 冒烟，而这三项的原始脚本
#   退出码口径**不一样**：
#      · compat-lock.mjs           0 = 通过，非 0 = 失败
#      · release.ps1 -VerifyOnly   0 = 通过，1 = 失败
#      · compose-smoke.ps1         0 = 通过，1 = 失败，**2 = 未验证（本机没 docker 等）**
#   以前 release.ps1 全链路里烟测返回 2 只打一行 WARN 就继续，最后还打印「发布自检通过」
#   —— 于是「没测」被读成了「通过」。这类假绿是本次要堵的那一类。
#
#   判定规则必须**只有一份**、且能在不启动任何子进程的情况下单测（否则没法证明
#   "脏树/未验证/子项失败"三种情况真的会让整体非零）。所以把规则放在这里：
#       ANY FAIL            ⇒ 整体 fail       退出码 1
#       否则 ANY UNVERIFIED ⇒ 整体 unverified 退出码 2（**未达成**，不是通过）
#       全部 PASS           ⇒ 整体 pass       退出码 0
#
#   约定：
#     · 本文件只做「数据 → 结论」，不跑命令、不写文件、不 exit、不 Set-StrictMode
#       （dot-source 的 StrictMode 会漏到调用方作用域）。
#     · 退出码 2 语义与 scripts/compose-smoke.ps1 一致：未验证 ≠ 通过。
# ============================================================================

$script:GateStatuses = @('PASS', 'FAIL', 'UNVERIFIED')

function New-GateCheck {
    <#
    .SYNOPSIS
        构造一条检查结果。Status 只允许 PASS / FAIL / UNVERIFIED（拼错就抛，避免"打错字变绿"）。
    .PARAMETER Name
        检查项名字（打印用，如「双仓组合锁」「产物↔清单」「compose 启动冒烟」）。
    .PARAMETER Status
        PASS / FAIL / UNVERIFIED。
    .PARAMETER Detail
        一句话证据（退出码、关键输出摘要、修法）。
    #>
    param(
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][ValidateSet('PASS', 'FAIL', 'UNVERIFIED')][string]$Status,
        [string]$Detail = ''
    )
    return [pscustomobject]@{
        Name   = $Name
        Status = $Status
        Detail = $Detail
    }
}

function ConvertFrom-ChildExitCode {
    <#
    .SYNOPSIS
        把子脚本退出码翻译成 PASS / FAIL / UNVERIFIED —— 每个子脚本一份口径，别在调用点再猜。
    .PARAMETER Kind
        compat       —— compat-lock.mjs --verify：0 通过，其它失败
        verifyonly   —— release.ps1 -VerifyOnly：0 通过，1 失败
        composesmoke —— compose-smoke.ps1：0 通过，1 失败，**2 未验证**
    .PARAMETER Code
        子进程退出码。
    #>
    param(
        [Parameter(Mandatory)][ValidateSet('compat', 'verifyonly', 'composesmoke')][string]$Kind,
        [Parameter(Mandatory)][int]$Code
    )
    if ($Code -eq 0) { return 'PASS' }
    if ($Kind -eq 'composesmoke' -and $Code -eq 2) { return 'UNVERIFIED' }
    return 'FAIL'
}

function ConvertTo-GateDockerPath {
    <#
    .SYNOPSIS
        把「Windows 形态的路径」翻成 docker 那一侧看得懂的形态（纯函数，可离线单测）。

    .DESCRIPTION
        为什么需要它：本仓的 docker 在 WSL 里（`wsl -e sudo docker`），而 compose/build 的
        路径是**给 docker 那一侧**用的 —— 传 `E:\我的世界ai\mindcraft` 进去，WSL 里的 docker
        看不到；必须给 `/mnt/e/我的世界ai/mindcraft`。以前每个脚本自己写一遍转换
        （release.ps1 / compose-smoke.ps1 各一份），验收门再把用户输入透传下去时就会
        "只有一半被转换"，于是报一个跟真实原因无关的错。

        规则（刻意保守，只做确定安全的转换）：
          · DockerExe 不带 wsl    → 原样返回（本机 docker 就认 Windows 路径）
          · 空串                  → 原样返回（空表示"用脚本自己的默认值"）
          · 已经是 /mnt/... 或 / 开头 → 原样返回（调用方已经给对了，不再二次转换）
          · X:\... 或 X:/...      → /mnt/<x>/...（盘符小写，反斜杠转正斜杠）

    .PARAMETER Path
        待转换的路径。
    .PARAMETER DockerExe
        docker 命令前缀（如 'docker' 或 'wsl -e sudo docker'）。只有它在 WSL 侧时才转换。
    #>
    param(
        [string]$Path = '',
        [string]$DockerExe = 'docker'
    )

    if (-not $Path) { return $Path }
    if (-not $DockerExe) { return $Path }
    if ($DockerExe -notmatch '(^|\s)wsl(\.exe)?(\s|$)') { return $Path }

    $p = $Path -replace '\\', '/'
    if ($p -match '^[A-Za-z]:/') {
        $drive = $p.Substring(0, 1).ToLowerInvariant()
        return ('/mnt/' + $drive + '/' + $p.Substring(3))
    }
    return $p
}

function Get-GateVerdict {
    <#
    .SYNOPSIS
        汇总整体结论：任一 FAIL ⇒ fail(1)；否则任一 UNVERIFIED ⇒ unverified(2)；否则 pass(0)。
    .OUTPUTS
        pscustomobject: Verdict(pass|fail|unverified) / ExitCode(0|1|2) / Headline / Counts
    #>
    param([object[]]$Checks = @())

    $all = @($Checks)
    $pass = @($all | Where-Object { $_.Status -eq 'PASS' }).Count
    $fail = @($all | Where-Object { $_.Status -eq 'FAIL' }).Count
    $unv = @($all | Where-Object { $_.Status -eq 'UNVERIFIED' }).Count
    $counts = [pscustomobject]@{ Total = $all.Count; Pass = $pass; Fail = $fail; Unverified = $unv }

    if ($fail -gt 0) {
        return [pscustomobject]@{
            Verdict  = 'fail'
            ExitCode = 1
            Headline = ("验收未通过：{0}/{1} 项通过，{2} 项失败，{3} 项未验证" -f $pass, $all.Count, $fail, $unv)
            Counts   = $counts
        }
    }
    if ($unv -gt 0) {
        return [pscustomobject]@{
            Verdict  = 'unverified'
            ExitCode = 2
            Headline = ("验收**未达成**：{0}/{1} 项通过，{2} 项**未验证**（未验证 ≠ 通过，不能发布）" -f $pass, $all.Count, $unv)
            Counts   = $counts
        }
    }
    if ($all.Count -eq 0) {
        # 一条检查都没跑 = 什么都没验证；绝不能当成通过
        return [pscustomobject]@{
            Verdict  = 'unverified'
            ExitCode = 2
            Headline = '验收**未达成**：没有任何检查项被执行（空集合不算通过）'
            Counts   = $counts
        }
    }
    return [pscustomobject]@{
        Verdict  = 'pass'
        ExitCode = 0
        Headline = ("验收通过：{0}/{0} 项通过（双仓组合 + 产物清单 + 启动冒烟）" -f $all.Count)
        Counts   = $counts
    }
}

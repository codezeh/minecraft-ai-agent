# 收紧 RCON 入站暴露（需管理员权限）
#
# 背景（2026-11-06 终审 R3 / F-SEC-202；2026-11-15 SEC-05 复核更正）：
#   Paper 1.21.8 **没有独立的 rcon 绑定参数** —— RCON 只能跟 server-ip 走。
#   ★ 2026-11-15 起 config/network.json 已改为 bind=localhost（SEC-02 方案 A，用户拍板），
#     于是 server.properties 的 server-ip=127.0.0.1 ⇒ 25575 **本身**已只监听回环地址。
#     ⇒ 本脚本的防火墙规则从此是**纵深/回退保护**，不再是唯一防线：
#       谁把 bind 改回 all（server-ip 变空），这条规则不用重装就仍然拦着 25575。
#   为什么当初用防火墙而不是直接收 server-ip：收 server-ip 到 127.0.0.1 会**连带收窄 25565**，
#   手机/局域网就进不来 —— 那时主服是 bind:all，所以只能单独拦 RCON 端口。
#   现在"局域网连不上"是用户主动选择的代价（不是 bug），见 config/network.json 里的说明。
#   另一条不变的事实：Windows 防火墙**不过滤 loopback** ⇒ 本规则不会误伤 bot
#   （bot 走 127.0.0.1:25575，与本规则无关）。
#
# 已做的缓解（**只写能自证的**）：
#   · rcon.password 强度：旧注释写着"已从 32 位轮换为 48 位随机串"，而 2026-11-15 实测
#     server/server.properties:46 是 **32 个十六进制字符**（= 128 bit 熵）—— 注释与事实不符，
#     已删除该断言。真实长度改为**运行时读文件核对**：-Verify 与安装后都会打印
#     "rcon.password 实测 N 个字符"，由 Get-RconPasswordAudit 判 <16 才告警。
#     要不要真换成 48 位属于**运行期操作**（改值 + 重启服务器），留给用户，脚本不代改。
#   · broadcast-rcon-to-ops=false（不给 341 个 op 播报运维动作）
#
# 本脚本做两件事：
#   1. 拦 TCP 25575 入站（任何 profile，含"公用网络"——只拦"专用网络"会漏掉咖啡厅 Wi-Fi 场景）
#   2. 打印验证方法
#
# 回滚：netsh advfirewall firewall delete rule name="deny-rcon-25575-in"
#
# 注意：防火墙规则**不入库、换机失效**，属"部署硬要求"。
#       无法用 git diff 证明，只能实测（这也是 F-SEC-202 的 honest 边界）。

# ★ R6 #48（2026-11-11）：新增 -Verify —— 只读自检，不需要管理员、不改任何东西。
#   为什么必须有它：这条防火墙规则**不入库、换机即失效**，在此之前没有任何脚本能验证它
#   （报告原话："该防护无法被任何脚本验证"）。start-panel 的前置检查现在会调用它，
#   于是"新机器上 25575 裸奔"从"没人知道"变成"每次启动都拒绝"。
#
# ★ R7 第 1 项（2026-11-14）：-Verify 从「形态自检」升级为「**有效性**自检」。
#   原来的判据只问"规则长得对不对"（Enabled/方向/Action/TCP/25575），有两个致命盲点：
#     ① 不看 Profile —— 只覆盖「域」的规则，在自家 Wi-Fi（专用）或咖啡厅（公用）上
#        一条包都不拦，而 -Verify 照样回 0「已收紧」。
#     ② 不看 Get-NetFirewallProfile 的 Enabled —— 防火墙整体被关掉时，规则还在、
#        形态还正确、回读还是 0，但一个包都不拦。
#   现在：形态（含 Profile 覆盖）+ 当前真实网络类别逐类的「防火墙 Enabled 且规则适用」。
#   退出码语义（四种非 0 都要能照做）：
#     0 = 规则在位、形态正确，且在当前网络类别下真的生效
#     1 = 规则不存在            ⇒ 25575 完全暴露
#     2 = 规则形态不对（含 Profile 不覆盖）⇒ 等于没装
#     3 = 规则形态对，但当前网络类别下不生效（该类防火墙被关 / 规则不适用该类）
#     4 = 无法判定（没有活动网络、或 NetSecurity 只读 cmdlet 不可用/抛错）
#   4 不许被读成通过：无法判定 = 没有证据证明被保护。
[CmdletBinding()]
param(
    [switch]$Verify
)

$ruleName = 'deny-rcon-25575-in'

# ── 判据 E：rcon.password 强度（只读，只核对长度，绝不打印口令本身）──────────
# ★ SEC-05（2026-11-15）：旧头注释写着"已从 32 位轮换为 48 位"，实测是 32 位 ——
#   提示文案与事实不符，而这类注释正是下一个人"跳过复核"的唯一依据。
#   所以这里把"长度"变成**每次都从文件读出来**的运行时事实，不再留猜测空间。
# 判定口径（刻意宽松）：
#   · 取不到（文件/行缺失）或 < 16 个字符 ⇒ 告警（读不到 = 无法自证；<16 = 64 bit 以下）
#   · 16..47 ⇒ 只陈述实测长度（32 hex = 128 bit 熵，爆破不可行，不告警）
#   · >= 48 ⇒ 陈述达标
# 不新增退出码：本脚本的退出码契约是 0/1/2/3/4（-Verify 的四种结论），
# 口令强度是"纵深有多硬"，不是"规则是否生效"，混进同一个码会让 start-panel 的门禁误判。
function Get-RconPasswordAudit {
    param([string]$PropertiesPath)
    $out = [ordered]@{ Ok = $false; Length = 0; Warn = $false; Lines = @() }
    if (-not (Test-Path -LiteralPath $PropertiesPath)) {
        $out.Warn = $true
        $out.Lines = @(('无法核对 rcon.password：找不到 ' + $PropertiesPath))
        return [pscustomobject]$out
    }
    $hit = Select-String -LiteralPath $PropertiesPath -Pattern '^[ \t]*rcon\.password[ \t]*=' -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $hit) {
        $out.Warn = $true
        $out.Lines = @('无法核对 rcon.password：文件里没有这一行（= RCON 没有口令，比长度不足更糟）—— 请人工确认')
        return [pscustomobject]$out
    }
    $pw = ($hit.Line -replace '^[ \t]*rcon\.password[ \t]*=', '').Trim()
    $out.Ok = $true
    $out.Length = $pw.Length
    # 熵只在"全是十六进制"时才敢下结论（32 hex = 128 bit）；别的字符集不做假设。
    $entropy = ''
    if ($pw -match '^[0-9a-fA-F]+$') { $entropy = ('，全十六进制 ⇒ 约 ' + ($pw.Length * 4) + ' bit 熵') }
    if ($pw.Length -lt 16) {
        $out.Warn = $true
        $out.Lines = @(("rcon.password 实测只有 {0} 个字符{1} —— 弱于 64 bit，建议换成 >= 32 位随机串后重启服务器" -f $pw.Length, $entropy))
    } elseif ($pw.Length -lt 48) {
        $out.Lines = @(("rcon.password 实测 {0} 个字符{1}；旧注释曾声称「已轮换为 48 位」，与事实不符，该断言已删除。>= 16 位不告警" -f $pw.Length, $entropy))
    } else {
        $out.Lines = @(("rcon.password 实测 {0} 个字符{1} —— 达到 48 位口径" -f $pw.Length, $entropy))
    }
    return [pscustomobject]$out
}

# ── 判据 A：规则的 Profile 是否覆盖某个网络类别 ─────────────────────────────
# Windows 防火墙规则的 Profile 是 Domain/Private/Public 的集合，也可能是 Any。
# 本机今天可能在家（专用）、明天在咖啡厅（公用），所以只认 Any 或"三类全覆盖"。
function Test-RconProfileApplies {
    param([string]$Profile, [string]$NetworkName)
    if ([string]::IsNullOrWhiteSpace($Profile)) { return $false }
    $set = @($Profile -split ',' | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ -ne '' })
    if ($set -contains 'any') { return $true }
    $n = $NetworkName.Trim().ToLowerInvariant()
    if ($set -contains $n) { return $true }
    # 网络类别叫 DomainAuthenticated，而规则里的枚举名是 Domain —— 两者都要认。
    if ($n -eq 'domain' -and ($set -contains 'domainauthenticated')) { return $true }
    if ($n -eq 'domainauthenticated' -and ($set -contains 'domain')) { return $true }
    return $false
}

function Test-RconProfileCoversAll {
    param([string]$Profile)
    foreach ($need in @('Domain', 'Private', 'Public')) {
        if (-not (Test-RconProfileApplies -Profile $Profile -NetworkName $need)) { return $false }
    }
    return $true
}

# ── 判据 B：规则形态（只读；每一项都给出人能看懂的原因）─────────────────────
function Get-RconRuleForm {
    param([string]$Name)
    $form = [ordered]@{
        Present   = $false
        Ok        = $false
        Enabled   = ''
        Direction = ''
        Action    = ''
        Protocol  = ''
        LocalPort = ''
        Profile   = ''
        Problems  = @()
    }
    $rule = Get-NetFirewallRule -DisplayName $Name -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $rule) { return [pscustomobject]$form }
    $form.Present = $true

    $problems = New-Object System.Collections.ArrayList
    try {
        $pf = $rule | Get-NetFirewallPortFilter
        $form.Protocol = ("{0}" -f $pf.Protocol)
        $form.LocalPort = ("{0}" -f $pf.LocalPort)
    }
    catch {
        [void]$problems.Add('读不到端口筛选器（Get-NetFirewallPortFilter 失败）')
    }
    $form.Enabled = ("{0}" -f $rule.Enabled)
    $form.Direction = ("{0}" -f $rule.Direction)
    $form.Action = ("{0}" -f $rule.Action)
    $form.Profile = ("{0}" -f $rule.Profile)

    if ($form.Enabled -ne 'True') { [void]$problems.Add("Enabled=$($form.Enabled)（应为 True）") }
    if ($form.Direction -ne 'Inbound') { [void]$problems.Add("Direction=$($form.Direction)（应为 Inbound）") }
    if ($form.Action -ne 'Block') { [void]$problems.Add("Action=$($form.Action)（应为 Block）") }
    if ($form.Protocol -ne 'TCP') { [void]$problems.Add("Protocol=$($form.Protocol)（应为 TCP）") }
    $ports = @("$($form.LocalPort)" -split ',' | ForEach-Object { $_.Trim() })
    if (-not ($ports -contains '25575')) { [void]$problems.Add("LocalPort=$($form.LocalPort)（应含 25575）") }
    if (-not (Test-RconProfileCoversAll -Profile $form.Profile)) {
        [void]$problems.Add("Profile=$($form.Profile)（必须为 Any，或同时覆盖 Domain/Private/Public；否则换到 Wi-Fi 就不生效）")
    }

    $form.Problems = @($problems)
    $form.Ok = ($problems.Count -eq 0)
    return [pscustomobject]$form
}

# 兼容旧调用点（install 分支的回读）：ok / missing / malformed 三态
function Get-RconRuleState {
    param([string]$Name)
    $form = Get-RconRuleForm -Name $Name
    if (-not $form.Present) { return 'missing' }
    if ($form.Ok) { return 'ok' }
    return 'malformed'
}

# ── 判据 C：当前真实网络类别（枚举不出结果 ≠ 安全）─────────────────────────
function Get-ActiveNetworkProfiles {
    # 返回 { Ok; Names=@(); Reason }
    if (-not (Get-Command Get-NetConnectionProfile -ErrorAction SilentlyContinue)) {
        return [pscustomobject]@{
            Ok = $false; Names = @()
            Reason = 'Get-NetConnectionProfile 不可用（这台机器没有 NetSecurity 只读 cmdlet），无法判定当前网络类别'
        }
    }
    $conns = @()
    try { $conns = @(Get-NetConnectionProfile -ErrorAction Stop) }
    catch {
        return [pscustomobject]@{
            Ok = $false; Names = @()
            Reason = ('Get-NetConnectionProfile 抛错：' + $_.Exception.Message + ' —— 无法判定当前网络类别')
        }
    }
    if ($conns.Count -eq 0) {
        return [pscustomobject]@{
            Ok = $false; Names = @()
            Reason = 'Get-NetConnectionProfile 没有返回任何活动网络（断网 / 全部网卡禁用），无法判定当前网络类别'
        }
    }
    $names = New-Object System.Collections.ArrayList
    foreach ($c in $conns) {
        $cat = ("{0}" -f $c.NetworkCategory)
        switch ($cat) {
            'DomainAuthenticated' { [void]$names.Add('Domain') }
            'Private'             { [void]$names.Add('Private') }
            'Public'              { [void]$names.Add('Public') }
            default               { [void]$names.Add($cat) }
        }
    }
    return [pscustomobject]@{ Ok = $true; Names = @($names | Select-Object -Unique); Reason = '' }
}

# ── 判据 D：某类防火墙是否启用（unknown 表示"问不出来"，不是"开着"）────────
function Get-FirewallProfileEnabled {
    param([string]$Name)
    if (-not (Get-Command Get-NetFirewallProfile -ErrorAction SilentlyContinue)) { return 'unknown' }
    try {
        $p = Get-NetFirewallProfile -Profile $Name -ErrorAction Stop | Select-Object -First 1
    }
    catch { return 'unknown' }
    if (-not $p) { return 'unknown' }
    return ("{0}" -f $p.Enabled)
}

# ── 汇总：规则在当前网络下是否真的生效（0 / 3 / 4）─────────────────────────
function Get-RconEffectiveness {
    param($Form)

    $active = Get-ActiveNetworkProfiles
    if (-not $active.Ok) {
        return [pscustomobject]@{ Code = 4; Reason = $active.Reason; Lines = @() }
    }

    $lines = New-Object System.Collections.ArrayList
    $bad = New-Object System.Collections.ArrayList
    $unknown = New-Object System.Collections.ArrayList

    foreach ($n in $active.Names) {
        $en = Get-FirewallProfileEnabled -Name $n
        $applies = Test-RconProfileApplies -Profile $Form.Profile -NetworkName $n
        [void]$lines.Add(("当前网络类别 {0}：该类防火墙 Enabled={1}，规则 Profile={2} 适用于该类={3}" -f $n, $en, $Form.Profile, $applies))
        if ($en -eq 'unknown') {
            [void]$unknown.Add("问不出 $n 类防火墙的 Enabled（Get-NetFirewallProfile 不可用或抛错）")
        }
        elseif ($en -ne 'True') {
            [void]$bad.Add("$n 类网络下防火墙 Enabled=$en（=被关掉了，规则不拦任何包）")
        }
        elseif (-not $applies) {
            [void]$bad.Add("规则 Profile=$($Form.Profile) 不适用于当前 $n 类网络")
        }
    }

    if ($bad.Count -gt 0) {
        return [pscustomobject]@{ Code = 3; Reason = ($bad -join '；'); Lines = @($lines) }
    }
    if ($unknown.Count -gt 0) {
        return [pscustomobject]@{ Code = 4; Reason = ($unknown -join '；'); Lines = @($lines) }
    }
    return [pscustomobject]@{ Code = 0; Reason = ''; Lines = @($lines) }
}

if ($Verify) {
    # ★ SEC-05：口令强度先核对（只读、不阻断、不改退出码）—— 它是"这条防线有多硬"的一部分，
    #   而旧注释恰恰在这里说过谎（见文件头更正）。
    $pwPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'data\server\server.properties'
    $pwAudit = Get-RconPasswordAudit -PropertiesPath $pwPath
    foreach ($l in @($pwAudit.Lines)) {
        Write-Host ('      ' + $l) -ForegroundColor $(if ($pwAudit.Warn) { 'Yellow' } else { 'DarkGray' })
    }

    $form = Get-RconRuleForm -Name $ruleName

    # ① 规则不存在：25575 完全暴露
    if (-not $form.Present) {
        Write-Host "  [missing] 没有防火墙规则 $ruleName —— RCON 25575 仍对外暴露" -ForegroundColor Yellow
        Write-Host '      不生效的原因：入站 block 规则根本不存在，同网段任何一台机器都能连 25575。' -ForegroundColor Yellow
        Write-Host '      修法：双击仓库根的「收紧RCON.bat」（需要一次 UAC）。它是幂等的：先删后加再回读。' -ForegroundColor Yellow
        exit 1
    }

    # ② 形态不对（含 Profile 不覆盖）：等于没装
    if (-not $form.Ok) {
        Write-Host "  [malformed] 防火墙规则 $ruleName 存在但形态不对 —— 它在当前网络下不生效" -ForegroundColor Yellow
        Write-Host ('      不生效的原因：' + ($form.Problems -join '；')) -ForegroundColor Yellow
        Write-Host ("      实际: Enabled={0} Direction={1} Action={2} Protocol={3} LocalPort={4} Profile={5}" -f `
            $form.Enabled, $form.Direction, $form.Action, $form.Protocol, $form.LocalPort, $form.Profile) -ForegroundColor DarkGray
        Write-Host '      修法：双击「收紧RCON.bat」重装一次（先删后加，会回读校验），然后重跑本自检。' -ForegroundColor Yellow
        exit 2
    }

    # ③ 形态对了，还要看当前网络类别下防火墙是否真的开着
    $eff = Get-RconEffectiveness -Form $form
    foreach ($l in @($eff.Lines)) { Write-Host ('      ' + $l) -ForegroundColor DarkGray }

    if ($eff.Code -eq 4) {
        Write-Host "  [undecidable] 无法判定 $ruleName 在当前网络下是否生效 —— 这不等于通过" -ForegroundColor Yellow
        Write-Host ('      无法判定的原因：' + $eff.Reason) -ForegroundColor Yellow
        Write-Host ("      规则本身: Enabled={0} Direction={1} Action={2} Protocol={3} LocalPort={4} Profile={5}" -f `
            $form.Enabled, $form.Direction, $form.Action, $form.Protocol, $form.LocalPort, $form.Profile) -ForegroundColor DarkGray
        Write-Host '      修法：① 确认这台机器有活动网络（插网线/连 Wi-Fi）后重跑本自检；' -ForegroundColor Yellow
        Write-Host '            ② 若是在无网络的机器上准备部署，请在有网络时补做一次；' -ForegroundColor Yellow
        Write-Host '            ③ 或者把 server.properties 的 enable-rcon 改成 false（机器人会失去 RCON 优雅关服）。' -ForegroundColor Yellow
        exit 4
    }

    if ($eff.Code -eq 3) {
        Write-Host "  [not-effective] 规则形态正确，但在当前网络下不生效 —— 25575 仍可从别的机器访问" -ForegroundColor Yellow
        Write-Host ('      不生效的具体原因：' + $eff.Reason) -ForegroundColor Yellow
        Write-Host ("      规则本身: Enabled={0} Direction={1} Action={2} Protocol={3} LocalPort={4} Profile={5}" -f `
            $form.Enabled, $form.Direction, $form.Action, $form.Protocol, $form.LocalPort, $form.Profile) -ForegroundColor DarkGray
        Write-Host '      修法：① 打开被关掉的那一类防火墙（需要管理员）：' -ForegroundColor Yellow
        Write-Host '               Set-NetFirewallProfile -Profile <上面列出的类别> -Enabled True' -ForegroundColor Yellow
        Write-Host '            ② 然后重跑本自检：powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\deny-rcon-25575-in.ps1 -Verify' -ForegroundColor Yellow
        Write-Host '            ③ 或把 server.properties 的 enable-rcon 改成 false。' -ForegroundColor Yellow
        exit 3
    }

    Write-Host "  [ok] 防火墙规则 $ruleName 在位，且在当前网络类别下生效：TCP 25575 入站 block、已启用" -ForegroundColor Green
    Write-Host ("      实际: Enabled={0} Direction={1} Action={2} Protocol={3} LocalPort={4} Profile={5}" -f `
        $form.Enabled, $form.Direction, $form.Action, $form.Protocol, $form.LocalPort, $form.Profile) -ForegroundColor DarkGray
    exit 0
}

$ErrorActionPreference = 'Stop'

# 管理员检查
$isAdmin = ([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host ''
    Write-Host '  [错误] 需要管理员权限。' -ForegroundColor Red
    Write-Host '         请右键本文件 → “以管理员身份运行”，或在管理员 PowerShell 里执行：' -ForegroundColor Yellow
    Write-Host '         powershell -ExecutionPolicy Bypass -File .\scripts\deny-rcon-25575-in.ps1' -ForegroundColor Yellow
    Write-Host ''
    Read-Host '按回车退出'
    exit 1
}

$ruleName = 'deny-rcon-25575-in'   # 定义在文件上部（-Verify 也要用）

# 先删同名旧规则（幂等）
netsh advfirewall firewall delete rule name="$ruleName" 2>$null | Out-Null

# 加拒绝规则。profile=any 覆盖 专用/公用/域 三种网络。
# 只拦"专用网络"会漏掉"公用网络"（酒店/咖啡厅 Wi-Fi），等于没拦。
netsh advfirewall firewall add rule `
    name="$ruleName" `
    dir=in action=block protocol=TCP localport=25575 profile=any `
    description="Block inbound RCON. Bot uses loopback; firewall does not filter loopback."

if ($LASTEXITCODE -ne 0) {
    Write-Host '  [错误] 添加规则失败（退出码 ' $LASTEXITCODE '）' -ForegroundColor Red
    Read-Host '按回车退出'
    exit 1
}

# ★ R6 #48（2026-11-11）：netsh 退出码 0 只证明"命令没报错"，不证明规则长成了要的样子
#   （组策略/安全软件可以吞掉它）。加完必须**独立回读**一次，形态不对就如实失败。
$state = Get-RconRuleState -Name $ruleName
if ($state -ne 'ok') {
    Write-Host ("  [错误] 规则已提交但回读形态不对：{0}" -f $state) -ForegroundColor Red
    Write-Host '         期望：入站 / Block / TCP / 本地端口 25575 / 已启用。' -ForegroundColor Yellow
    Write-Host '         可能原因：组策略接管了防火墙、或安全软件还原了规则。' -ForegroundColor Yellow
    Read-Host '按回车退出'
    exit 1
}

Write-Host ''
Write-Host '  ✅ 已添加入站拒绝规则：TCP 25575（RCON），profile=any' -ForegroundColor Green
Write-Host ''
# ★ R7 第 1 项（2026-11-14）：装完 ≠ 生效。
#   上面那段形态回读只证明"规则长得对"，不证明它此刻拦得住包 —— 例如这一类防火墙
#   被整体关掉时，规则在位、形态正确、回读也是 0，但一个包都不拦。
#   所以这里用**与 -Verify 完全相同的判据**（Get-RconEffectiveness）再核对一次。
#   注意：本脚本的退出码保持原语义（0 = 规则已安装且回读通过），但 start-panel 的
#   门禁用的是同一判据 —— 不生效时它会**拒绝启动**，不会把"装过"当"安全"。
$effAfter = Get-RconEffectiveness -Form (Get-RconRuleForm -Name $ruleName)
if ($effAfter.Code -eq 0) {
    Write-Host '  ✅ 当前网络类别下确实生效（逐类核对如下）' -ForegroundColor Green
    foreach ($l in @($effAfter.Lines)) { Write-Host ('      ' + $l) -ForegroundColor DarkGray }
} else {
    Write-Host ("  [警告] 规则已添加，但**当前网络下不生效**（判定码 {0}）" -f $effAfter.Code) -ForegroundColor Red
    Write-Host ('         具体原因：' + $effAfter.Reason) -ForegroundColor Yellow
    foreach ($l in @($effAfter.Lines)) { Write-Host ('      ' + $l) -ForegroundColor DarkGray }
    Write-Host '         修法：打开被关掉的那一类防火墙（需要管理员），例如：' -ForegroundColor Yellow
    Write-Host '               Set-NetFirewallProfile -Profile <上面列出的类别> -Enabled True' -ForegroundColor Yellow
    Write-Host '         然后重跑自检：scripts\deny-rcon-25575-in.ps1 -Verify' -ForegroundColor Yellow
    Write-Host '         说明：r13 起启动路径零门禁，这种情况不会拦住面板启动；' -ForegroundColor DarkGray
    Write-Host '               但同网段可以暴破 rcon.password——拦防火墙或改 server-ip 才是真修法。' -ForegroundColor DarkGray
}

# ★ SEC-05：装完也把口令强度实测一遍（同一份判据，只读）。
$pwAudit = Get-RconPasswordAudit -PropertiesPath (Join-Path (Split-Path -Parent $PSScriptRoot) 'data\server\server.properties')
Write-Host '  ── rcon.password 强度（实测，不是注释）───────────────' -ForegroundColor Cyan
foreach ($l in @($pwAudit.Lines)) {
    Write-Host ('      ' + $l) -ForegroundColor $(if ($pwAudit.Warn) { 'Yellow' } else { 'DarkGray' })
}
Write-Host ''

Write-Host '  ── 怎么验证（缺一不可）───────────────────────────────' -ForegroundColor Cyan
Write-Host '  A. 本机 loopback 仍通（证明 bot 没被误伤）：'
Write-Host '       node -e "const net=require(\"net\");const s=net.connect(25575,\"127.0.0.1\",()=>{console.log(\"loopback OK\");s.end()});s.on(\"error\",e=>console.log(\"loopback FAIL\",e.message))"'
Write-Host ''
Write-Host '  B. 另一台机器打本机 LAN IP 的 25575 应【不通】：'
Write-Host '       在另一台机器 PowerShell：Test-NetConnection <本机LANIP> -Port 25575'
Write-Host '       判定：TcpTestSucceeded=False（或超时）= ✅ 通过；只有 True 才算失败。'
Write-Host '       注意：block 规则通常表现为**超时**而非"拒绝连接"，两者都算通过。'
Write-Host ''
Write-Host '  C. 另一台机器打 25565 应【仍通】（证明手机/局域网没坏）：'
Write-Host '       Test-NetConnection <本机LANIP> -Port 25565  →  TcpTestSucceeded=True'
Write-Host ''
Write-Host '  ⚠️ 不要用 netstat 判断这条修复：防火墙拦的是**数据包**，不改**监听地址**，'
Write-Host '     所以 0.0.0.0:25575 仍会显示 LISTENING —— 那是正常的。'
Write-Host ''
Write-Host '  ── 回滚 ──────────────────────────────────────────────' -ForegroundColor DarkGray
Write-Host ("  netsh advfirewall firewall delete rule name=" + [char]34 + $ruleName + [char]34) -ForegroundColor DarkGray
Write-Host ''
Read-Host '按回车退出'

# Minecraft AI 陪玩面板 —— 凭据文件 ACL 加固
#
# ★ OPS-004（2026-11-06 深度检查）[P1]
#
# 缺陷原貌：实测这三个文件的 DACL 都是从父目录**继承**来的，包含
#     NT AUTHORITY\Authenticated Users | Modify
#     BUILTIN\Users                  | ReadAndExecute
#   ⇒ 同一台 Windows 主机上的另一个非管理员账户**能读**控制台令牌、模型 API Key、RCON 密码，
#     而且**能改**（改 RCON 密码 = 让优雅关服失效；改 token = 抢控制台）。
#   mindserver.js 给 token 文件设的 POSIX mode 0600 在 NTFS 上完全不生效，
#   报告里那句"看起来设了权限其实没设"就是这个。
#
# 修法：把这三个文件的 DACL 改成**非继承**，只留三类主体：
#     当前账户（应用自己以它运行）、SYSTEM、Administrators。
#   不碰父目录（默认）：NTFS 判断"能不能读这个文件"看的是文件自己的 DACL，
#   目录只提供"能不能穿过"，所以文件级收口就够，且不会把 git / 编辑器搞坏。
#
# 用法：
#   powershell -NoProfile -File scripts\harden-credentials-acl.ps1            # 只体检，不改（默认）
#   powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Apply     # 真的改
#   powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Rollback  # 回滚（两步，见下）
#
# ★ SEC-01（2026-11-15）：目录目标是**默认**的。以前必须显式加 -GuardParentWrites 才会动目录，
#   于是 server\（含 server\plugins —— 投一个 jar 即代码执行）、config\（改 backup.json 就吐明文
#   RCON 口令）、backups\、logs\ 一直对 Authenticated Users 可写，脚本却把"文件都收口了"报成成功。
#   现在 $dirTargets 默认全部按「去写保读」收口；-IncludeParents 仍是更强的整体锁定。
#
# 回滚（★ OPS-07：以前只给了危险的那一半 —— /inheritance:e 只恢复继承，脚本写下的显式 ACE 还在，
#   回滚后反而**更宽**。真实可逆必须是两步）：
#   1) icacls <目标> /inheritance:e            # 恢复继承
#   2) icacls <目标> /remove:g "<当前账户>" "NT AUTHORITY\SYSTEM" "BUILTIN\Administrators" "NT AUTHORITY\Authenticated Users"
#      # 移除脚本加的显式 ACE（icacls /remove:g 只删显式项，继承来的会自动回来）
#   或者直接：scripts\harden-credentials-acl.ps1 -Rollback
#   （对当前清单里的每个目标执行上面两步，并逐项复验"继承已恢复且脚本的显式 ACE 已消失"）
#
# 幂等：重复跑不会叠加 ACE（每轮先清掉该文件上的显式规则再写回固定的三条）。

[CmdletBinding()]
param(
    [switch]$Apply,
    [switch]$IncludeParents,
    # ★ R5-010：对 $dirTargets 做「去写保读」收口 —— 去掉 Authenticated Users 等非白名单主体的写/删权限
    #   （否则别人可以删掉 keys.json 再放一个），但**保留 读+遍历**（git / 编辑器 / node 仍要能读）。
    #   与 -IncludeParents（把目录整体锁成三条 FullControl）是两种强度，互不覆盖。
    # ★ SEC-01（2026-11-15）：这已是**默认行为**，本开关只为兼容旧命令行保留（不再作为前置条件）。
    [switch]$GuardParentWrites,
    # ★ OPS-07：真实可逆的回滚 —— 恢复继承 **并且**移除脚本写下的显式 ACE（两步都做，逐项复验）。
    [switch]$Rollback,
    # ★ SEC-01 纵深：给 server\plugins 追加一条「拒绝写/删」的显式 Deny。
    #   默认**不开**：Deny 优先级最高，而 Administrators 属于 Authenticated Users ⇒
    #   开了之后运营者自己也放不进 jar（要 takeown 才能救回来）。
    #   只在"插件集已定稿、不再手工投 jar"的机器上显式打开。
    [switch]$DenyPluginsWrite
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$root = Split-Path -Parent $PSScriptRoot
$me   = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

# 三个真实存在的凭据/隐私文件（报告点名的位置）
# R6 #55：覆盖面。人设文件可能内嵌 API Key、vault 有盐、config 有准入策略。
$fileTargets = @(
    'mindcraft\.mindserver-token',
    'mindcraft\keys.json',
    'server\server.properties',
    'server-test\server.properties',
    'mindcraft\profiles\*.json',
    'mindcraft\.env*',
    'mindcraft\vault\*',
    'config\*.json',
    # ★ SEC-03：config/ 下不止 json —— yml/yaml 一样能改准入策略/端口，声明了就得收
    'config\*.yml',
    'config\*.yaml'
)
# ★ SEC-01：目录清单 = 提权面清单。server\plugins 单独列出：Paper 会加载 plugins\ 下所有 jar，
#   对 plugins\ 可写 ⇒ 以运营者身份任意代码执行（这是本清单里最该守住的一条）。
$dirTargets = @('mindcraft', 'server', 'server\plugins', 'config', 'backups', 'logs', 'web', 'scripts')

# 允许的三类主体
$allowed = @($me, 'NT AUTHORITY\SYSTEM', 'BUILTIN\Administrators')

# 判定"这个 ACE 该不该消失"：主体不在允许清单里就算问题
# 只读类权限（R5-010：目录上保留 读+遍历 是**允许**的，只有写/删才算过宽）
$readOnlyRights = @('ReadAndExecute', 'Read', 'ReadAndExecute, Synchronize', 'Read, Synchronize')

function Get-Verdict([System.Security.AccessControl.FileSystemAccessRule]$rule, [bool]$allowReadOnlyForOthers = $false) {
    $id = $rule.IdentityReference.Value
    if ($allowed -contains $id) { return 'ok' }
    if ($rule.AccessControlType -eq 'Deny') { return 'ok' }   # 显式拒绝不构成放开
    if ($allowReadOnlyForOthers -and ($readOnlyRights -contains $rule.FileSystemRights.ToString())) { return 'ok-readonly' }
    return 'too-broad'
}

function Get-AclFingerprint($acl) {
    return (@($acl.Access | ForEach-Object {
        $_.IdentityReference.Value + '|' + $_.FileSystemRights + '|' + $_.AccessControlType
    } | Sort-Object) -join ';')
}

# ★ OPS-07 的另一半：光看"是否断开继承"不够 —— 目标 DACL 与父目录**完全一致**，
#   等价于"从来没被本脚本碰过"（典型现场：config\*.json 声明在清单里但从未 -Apply）。
#   这条只作提示，不重复计数（上面那行"继承父目录（需要收口）"已经把它算成需要收口）。
function Test-MirrorsParent([string]$path) {
    try {
        $parent = Split-Path -Parent $path
        if (-not $parent -or -not (Test-Path -LiteralPath $parent)) { return $false }
        $self = Get-Acl -Path $path
        if ($self.AreAccessRulesProtected) { return $false }
        return ((Get-AclFingerprint $self) -eq (Get-AclFingerprint (Get-Acl -Path $parent)))
    } catch { return $false }
}

function Show-Acl([string]$path, [bool]$allowReadOnlyForOthers = $false) {
    $acl = Get-Acl -Path $path
    $inherited = -not $acl.AreAccessRulesProtected
    Write-Host ("  DACL: {0}" -f $(if ($inherited) { '继承父目录（需要收口）' } else { '非继承（已收口）' })) `
        -ForegroundColor $(if ($inherited) { 'Yellow' } else { 'Green' })
    if (Test-MirrorsParent $path) {
        Write-Host '  提示：本目标的 DACL 与父目录完全一致 ⇒ 看不出任何收口痕迹（很可能声明了但从未 -Apply）' -ForegroundColor Yellow
    }
    foreach ($rule in $acl.Access) {
        $v = Get-Verdict $rule $allowReadOnlyForOthers
        $mark = if ($v -eq 'ok') { '  ok ' } elseif ($v -eq 'ok-readonly') { '  ro ' } else { '  !! ' }
        $color = if ($v -eq 'ok') { 'DarkGray' } elseif ($v -eq 'ok-readonly') { 'DarkCyan' } else { 'Red' }
        Write-Host ("{0}{1} | {2} | {3} | 继承={4}" -f $mark, $rule.IdentityReference.Value,
            $rule.FileSystemRights, $rule.AccessControlType, $rule.IsInherited) -ForegroundColor $color
    }
    return ($acl.Access | Where-Object { (Get-Verdict $_ $allowReadOnlyForOthers) -notin @('ok', 'ok-readonly') }).Count
}

function Test-NeedsHardening([string]$path, [bool]$allowReadOnlyForOthers = $false) {
    $acl = Get-Acl -Path $path
    if (-not $acl.AreAccessRulesProtected) { return $true }
    return (@($acl.Access | Where-Object { (Get-Verdict $_ $allowReadOnlyForOthers) -eq 'too-broad' }).Count -gt 0)
}

function Set-HardenedAcl([string]$path, [bool]$isDir) {
    $acl = Get-Acl -Path $path

    # 1) 断开继承，并且**不保留**已继承的规则
    $acl.SetAccessRuleProtection($true, $false)

    # 2) 清掉所有现存的显式规则（先快照成数组再删，边遍历边删会漏）
    $existing = @($acl.Access)
    foreach ($rule in $existing) {
        [void]$acl.RemoveAccessRule($rule)
    }

    # 3) 只写回三条：当前账户 / SYSTEM / Administrators
    $inheritFlags = if ($isDir) {
        [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    } else {
        [System.Security.AccessControl.InheritanceFlags]'None'
    }
    $propagation = if ($isDir) {
        [System.Security.AccessControl.PropagationFlags]'None'
    } else {
        [System.Security.AccessControl.PropagationFlags]'None'
    }
    foreach ($id in $allowed) {
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
            $id,
            [System.Security.AccessControl.FileSystemRights]'FullControl',
            $inheritFlags,
            $propagation,
            [System.Security.AccessControl.AccessControlType]'Allow'
        )
        $acl.AddAccessRule($rule)
    }

    Set-Acl -Path $path -AclObject $acl
}

# ── R5-010：目录的「去写保读」收口 ───────────────────────────────────────────
#
# 为什么不能直接用 Set-HardenedAcl：那会把目录锁成「只有三条 FullControl」，
# 把 读/遍历 也一起收回 —— git、编辑器、node 都可能因为读不到而报错，
# 属于「修安全问题顺手把工具链弄坏」。
#
# R5-010 要挡的是**写**：Authenticated Users:(M) 意味着别人可以把 keys.json
# 删掉再放一个（文件自身 ACL 收得再紧也没用，因为目录允许 DeleteChild）。
# 所以这里：断开继承 → 清空 → 白名单三条 FullControl（含子对象）
#           → 其他已认证账户只留 ReadAndExecute（读+遍历，不含写/删）。
function Set-DirWriteGuard([string]$path) {
    # ★ 用 icacls 而不是 Set-Acl：
    #   Set-Acl 会连 **SACL** 一起写，非管理员进程没有 SeSecurityPrivilege 就会直接失败
    #   （实测报 "The process does not possess the SeSecurityPrivilege privilege"）。
    #   而 R5-010 要的本来只是「去掉目录上的写权限」，icacls 只动 DACL，正好够用、也不需要提权。
    $who = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

    # 1) 断开继承，并且**不保留**继承来的规则
    & icacls $path /inheritance:r | Out-Null
    if ($LASTEXITCODE -ne 0) { throw ("icacls /inheritance:r 失败：" + $path) }

    # 2) 摘掉所有「已认证账户 / Users」的 ACE（里面就含着 Modify）
    #    remove 对"本来就没有"的主体返回非 0，这里不当作失败。
    & icacls $path /remove:g "NT AUTHORITY\Authenticated Users" "BUILTIN\Users" | Out-Null

    # 3) 白名单三条 FullControl（含子对象）+ 其他已认证账户只读（读+遍历，不含写/删）
    $grants = @(
        ($who + ":(OI)(CI)F"),
        "NT AUTHORITY\SYSTEM:(OI)(CI)F",
        "BUILTIN\Administrators:(OI)(CI)F",
        "NT AUTHORITY\Authenticated Users:(OI)(CI)RX"
    )
    & icacls $path /grant:r $grants | Out-Null
    if ($LASTEXITCODE -ne 0) { throw ("icacls /grant:r 失败：" + $path) }
}

Write-Host '============================================================' -ForegroundColor DarkCyan
Write-Host '  凭据文件 ACL 加固（OPS-004）' -ForegroundColor White
Write-Host ("  模式：{0}" -f $(if ($Rollback) { 'ROLLBACK（恢复继承 + 清掉脚本的显式 ACE）' } elseif ($Apply) { 'APPLY（会真的改）' } else { '体检（不改；加 -Apply 才动手）' })) -ForegroundColor $(if ($Apply -or $Rollback) { 'Yellow' } else { 'Gray' })
Write-Host ("  当前账户：{0}" -f $me) -ForegroundColor DarkGray
Write-Host '============================================================' -ForegroundColor DarkCyan
Write-Host ''

$targets = @()
foreach ($rel in $fileTargets) {
    # R6 #55：支持通配（profiles\*.json / vault\* / .env*），逐个展开成真实文件。
    if ($rel -match '[*?]') {
        $hits = @(Get-Item -Path (Join-Path $root $rel) -ErrorAction SilentlyContinue | Where-Object { -not $_.PSIsContainer })
        if ($hits.Count -eq 0) { Write-Host ("[跳过] 无匹配：{0}" -f $rel) -ForegroundColor DarkYellow; continue }
        foreach ($h in $hits) { $targets += [pscustomobject]@{ Path = $h.FullName; Dir = $false; Mode = 'file' } }
        continue
    }
    $p = Join-Path $root $rel
    if (Test-Path -LiteralPath $p) { $targets += [pscustomobject]@{ Path = $p; Dir = $false; Mode = 'file' } }
    else { Write-Host ("[跳过] 不存在：{0}" -f $rel) -ForegroundColor DarkYellow }
}
# ★ R5-009/R5-010：文件目标记 Mode='file'；目录目标按开关记 'lockdown' 或 'writeguard'
# ★ SEC-01（2026-11-15）：目录**默认**就是目标（不再要 -GuardParentWrites 前置）。
#   "为什么默认"：目录可写 ⇒ 文件级加固可被绕过（删掉 keys.json 再放一个；往 plugins 投 jar）。
#   只体检不改也仍然安全 —— 默认（无 -Apply）只读不写。
$dirMode = if ($IncludeParents) { 'lockdown' } else { 'writeguard' }
if ($GuardParentWrites -and -not $IncludeParents) {
    Write-Host '[说明] -GuardParentWrites 已是默认行为（目录目标一律「去写保读」），本开关仅为兼容保留。' -ForegroundColor DarkGray
}
foreach ($rel in $dirTargets) {
    $p = Join-Path $root $rel
    if (Test-Path -LiteralPath $p) {
        $targets += [pscustomobject]@{ Path = $p; Dir = $true; Mode = $dirMode }
    } else {
        Write-Host ("[跳过] 目录不存在：{0}" -f $rel) -ForegroundColor DarkYellow
    }
}

# ★ SEC-01 验收面：把"这一轮到底覆盖了哪些目标"打成一张清单。
#   以前这份清单只存在于脚本内部（= 覆盖漏洞看不见），现在它就是验收证据：
#   server\plugins / config / backups / logs 必须出现在这里，缺一个就是清单退回旧形态。
Write-Host ('--- 目标清单（共 {0} 项：目录 {1} / 文件 {2}）---' -f `
    $targets.Count, @($targets | Where-Object { $_.Dir }).Count, @($targets | Where-Object { -not $_.Dir }).Count) -ForegroundColor Cyan
foreach ($t in @($targets | Where-Object { $_.Dir })) {
    Write-Host ("  [DIR /{0}] {1}" -f $t.Mode, $t.Path) -ForegroundColor DarkCyan
}
foreach ($t in @($targets | Where-Object { -not $_.Dir })) {
    Write-Host ("  [FILE]     {0}" -f $t.Path) -ForegroundColor DarkGray
}
Write-Host ''

# ── OPS-07：-Rollback —— 真实可逆（两步都做，然后逐项复验）────────────────────
# 为什么不是"只 /inheritance:e"：那只把父目录的 ACE 接回来，脚本写下的显式 Allow 仍在 ⇒
# 回滚后的 DACL 是「父目录的宽规则 + 脚本的三条窄规则」的并集，比加固前**更宽**。
# 实测（临时目录）：/inheritance:e 之后再 /remove:g 这四个主体，只删显式项、继承项自动回来。
if ($Rollback) {
    $rbSubjects = @($me, 'NT AUTHORITY\SYSTEM', 'BUILTIN\Administrators', 'NT AUTHORITY\Authenticated Users')
    $rbFail = 0
    foreach ($t in $targets) {
        Write-Host ("--- 回滚 {0}" -f $t.Path) -ForegroundColor Cyan
        # 1) 恢复继承
        & icacls $t.Path /inheritance:e | Out-Null
        if ($LASTEXITCODE -ne 0) {
            $rbFail++
            Write-Host ("  !! /inheritance:e 失败（退出码 {0}）：{1}" -f $LASTEXITCODE, $t.Path) -ForegroundColor Red
            Write-Host ''
            continue
        }
        # 2) 移除脚本加的显式 ACE（无匹配时 icacls 返回非 0，不当作失败）
        & icacls $t.Path /remove:g @rbSubjects | Out-Null

        # 3) 复验：继承必须已恢复，且这四个主体不得再留显式 Allow
        $aclNow = Get-Acl -Path $t.Path
        $left = @($aclNow.Access | Where-Object {
            (-not $_.IsInherited) -and ($_.AccessControlType -eq 'Allow') -and ($rbSubjects -contains $_.IdentityReference.Value)
        })
        if ($aclNow.AreAccessRulesProtected) {
            $rbFail++
            Write-Host '  !! 仍是"断开继承"状态（回滚没生效）' -ForegroundColor Red
        } elseif ($left.Count -gt 0) {
            $rbFail++
            $names = (($left | ForEach-Object { $_.IdentityReference.Value + ':' + $_.FileSystemRights }) -join ', ')
            Write-Host ('  !! 仍残留脚本的显式 ACE：' + $names) -ForegroundColor Red
        } else {
            Write-Host '  ok 继承已恢复，脚本加的显式 ACE 已移除' -ForegroundColor Green
        }
        Write-Host ''
    }
    if ($rbFail -gt 0) {
        Write-Host ("[回滚结果] {0} 个目标没回到继承状态 —— 手工核对：" -f $rbFail) -ForegroundColor Red
        Write-Host '            icacls <目标> /inheritance:e' -ForegroundColor Red
        Write-Host '            icacls <目标> /remove:g "<当前账户>" "NT AUTHORITY\SYSTEM" "BUILTIN\Administrators" "NT AUTHORITY\Authenticated Users"' -ForegroundColor Red
        exit 4
    }
    Write-Host '[回滚完成] 所有目标已恢复继承，脚本写的显式 ACE 已清除。' -ForegroundColor Green
    exit 0
}

$problems = 0
foreach ($t in $targets) {
    Write-Host ("--- {0}" -f $t.Path) -ForegroundColor Cyan
    $problems += Show-Acl $t.Path ($t.Mode -eq 'writeguard')
    Write-Host ''
}

if (-not $Apply) {
    if ($problems -gt 0) {
        Write-Host ("[体检结果] 发现 {0} 条过宽 ACE。跑一次加 -Apply 收口：" -f $problems) -ForegroundColor Yellow
        Write-Host '            powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Apply' -ForegroundColor Yellow
        Write-Host '            ★ 新增目标（新目录 / 新配置 / 新 token）必须**重跑** -Apply：本脚本是时点快照，不是常驻策略。' -ForegroundColor Yellow
        exit 3
    }
    Write-Host '[体检结果] 已经是收口状态，无需改动。' -ForegroundColor Green
    Write-Host '           注意：本结论只覆盖上表列出的目标 —— 清单之外的文件/目录没有被检查过。' -ForegroundColor DarkGray
    exit 0
}

foreach ($t in $targets) {
    $allowRo = ($t.Mode -eq 'writeguard')
    if (-not (Test-NeedsHardening $t.Path $allowRo)) {
        Write-Host ("[已是收口] {0}" -f $t.Path) -ForegroundColor Green
        continue
    }
    if ($t.Mode -eq 'writeguard') {
        Write-Host ("[去写保读] {0}" -f $t.Path) -ForegroundColor Yellow
        Set-DirWriteGuard $t.Path
        # ★ SEC-01 纵深：server\plugins 是"投 jar 即执行"的入口。默认只靠 writeguard（非白名单主体
        #   只剩 RX）；-DenyPluginsWrite 再叠一条 Deny（写/追加/删/删子项），Deny 优先于任何 Allow。
        if ($DenyPluginsWrite -and ($t.Path -ieq (Join-Path $root 'server\plugins'))) {
            & icacls $t.Path /deny "NT AUTHORITY\Authenticated Users:(OI)(CI)(WD,AD,DE,DC)" | Out-Null
            if ($LASTEXITCODE -ne 0) {
                Write-Host ("  !! 追加 Deny 失败（退出码 {0}）：{1}" -f $LASTEXITCODE, $t.Path) -ForegroundColor Red
            } else {
                Write-Host '  [纵深] 已加 Deny 写/删（Administrators 也在被挡之列 —— 要投 jar 需先 takeown 或去掉这条 Deny）' -ForegroundColor Yellow
            }
        }
    } else {
        Write-Host ("[加固] {0}" -f $t.Path) -ForegroundColor Yellow
        Set-HardenedAcl -path $t.Path -isDir $t.Dir
    }
}

Write-Host ''
Write-Host '--- 复验 ---' -ForegroundColor Cyan
$after = 0
foreach ($t in $targets) {
    Write-Host ("--- {0}" -f $t.Path) -ForegroundColor Cyan
    $after += Show-Acl $t.Path ($t.Mode -eq 'writeguard')
    Write-Host ''
}

if ($after -gt 0) {
    Write-Host ("[结果] 仍有 {0} 条过宽 ACE —— 没修干净，请人工核对。" -f $after) -ForegroundColor Red
    exit 4
}

Write-Host '--- 应用可用性自检 ---' -ForegroundColor Cyan
# 加固后必须确认"当前账户"仍能读写（应用就是用它跑的），否则等于把应用自己锁在外面。
#
# ★ OPS-09（2026-11-15）：判据是**权限**，不是**内容**。
#   旧实现 `$bytes = ReadAllBytes(...); if ($bytes.Length -eq 0) { throw '读到了空文件' }`
#   把**合法的 0 字节文件**（token 首次创建、空的 .env 模板、vault 里的占位文件）判成
#   "把自己锁在外面" ⇒ 误报 exit 5 ⇒ 反过来驱动一次**危险回滚**（把加固撤掉）。
#   现在只开句柄判权限：
#     读句柄开不了（UnauthorizedAccessException/SecurityException）⇒ 读权限丢了 ⇒ 失败
#     写句柄开不了（同上）                                          ⇒ 写权限丢了 ⇒ 失败
#     其它异常（Sharing violation：别的进程正持有该文件）           ⇒ **不是权限问题**，只提示
#   顺便：不再 ReadAllBytes（既不按内容误判，也不会把整个文件读进内存）。
function Test-FileReadWrite([string]$path) {
    $r = [ordered]@{ Readable = $true; Writable = $true; Note = '' }
    # 读：开句柄 + 读 1 字节（0 字节文件读回 $null，合法）
    try {
        $fs = [System.IO.File]::Open($path, [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        try { [void]$fs.ReadByte() } finally { $fs.Dispose() }
    } catch [System.UnauthorizedAccessException] {
        $r.Readable = $false
    } catch [System.Security.SecurityException] {
        $r.Readable = $false
    } catch {
        $r.Note += ('读句柄被占用（非权限问题）：' + $_.Exception.Message)
    }
    # 写：只开写句柄再关掉 —— 不写一个字节，内容与大小都不变
    try {
        $fs = [System.IO.File]::Open($path, [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
        $fs.Dispose()
    } catch [System.UnauthorizedAccessException] {
        $r.Writable = $false
    } catch [System.Security.SecurityException] {
        $r.Writable = $false
    } catch {
        if ($r.Note) { $r.Note += '；' }
        $r.Note += ('写句柄被占用（非权限问题）：' + $_.Exception.Message)
    }
    return [pscustomobject]$r
}

$rwOk = $true
foreach ($t in $targets | Where-Object { -not $_.Dir }) {
    $probe = Test-FileReadWrite $t.Path
    if ($probe.Readable -and $probe.Writable) {
        $len = (Get-Item -LiteralPath $t.Path).Length
        Write-Host ("  ok  可读可写：{0}（{1} 字节{2}）" -f (Split-Path -Leaf $t.Path), $len,
            $(if ($len -eq 0) { '，空文件是合法内容，不算异常' } else { '' })) -ForegroundColor DarkGray
        if ($probe.Note) { Write-Host ('      注：' + $probe.Note) -ForegroundColor DarkYellow }
    } else {
        $rwOk = $false
        $lost = @()
        if (-not $probe.Readable) { $lost += '读' }
        if (-not $probe.Writable) { $lost += '写' }
        Write-Host ("  !!  当前账户丢了{0}权限：{1}" -f ($lost -join '/'), $t.Path) -ForegroundColor Red
        if ($probe.Note) { Write-Host ('      ' + $probe.Note) -ForegroundColor DarkYellow }
    }
}

if (-not $rwOk) {
    Write-Host '[结果] 加固把应用自己锁在外面了（当前账户丢了读或写权限）。真实可逆的回滚是**两步**：' -ForegroundColor Red
    Write-Host '        icacls <目标> /inheritance:e' -ForegroundColor Red
    Write-Host '        icacls <目标> /remove:g "<当前账户>" "NT AUTHORITY\SYSTEM" "BUILTIN\Administrators" "NT AUTHORITY\Authenticated Users"' -ForegroundColor Red
    Write-Host '       或一条命令：powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Rollback' -ForegroundColor Red
    exit 5
}

Write-Host ''
Write-Host '[完成] 凭据/配置/提权目录已只允许 当前账户/SYSTEM/Administrators（目录另留 Authenticated Users 只读）。' -ForegroundColor Green
Write-Host '       回滚是两步（只做第一步会**更宽**）：' -ForegroundColor DarkGray
Write-Host '         1) icacls <目标> /inheritance:e' -ForegroundColor DarkGray
Write-Host '         2) icacls <目标> /remove:g "<当前账户>" "NT AUTHORITY\SYSTEM" "BUILTIN\Administrators" "NT AUTHORITY\Authenticated Users"' -ForegroundColor DarkGray
Write-Host '       或一条命令：powershell -NoProfile -File scripts\harden-credentials-acl.ps1 -Rollback' -ForegroundColor DarkGray
exit 0

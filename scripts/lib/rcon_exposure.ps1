# ============================================================================
# rcon_exposure.ps1 -- testable decision logic for the RCON exposure gate
#                      (R7 item 1: fail closed)
#
# Why this file exists:
#   R6 #48 added a read-only self-check for the firewall rule, but the check
#   only looked at the SHAPE of the rule (Enabled / Direction / Action / TCP /
#   25575).  It ignored two things that decide whether the rule actually
#   protects anything:
#     * the rule's Profile (a Domain-only rule does nothing on Wi-Fi), and
#     * Get-NetFirewallProfile .Enabled for the profiles this machine is
#       CURRENTLY attached to (a rule inside a disabled firewall blocks zero
#       packets).
#   And start-panel.ps1 turned every non-zero exit code into a warning and
#   kept going -- i.e. "RCON reachable from the LAN" was a yellow line, not a
#   refusal.  This file holds the decision as a pure function: facts in,
#   verdict out, no I/O, so scripts/tests/ops-regression.mjs can dot-source it
#   and feed fabricated facts.  If someone flips the verdict back to "warn and
#   continue", that gate goes red.
#
#   ASCII only on purpose: Windows PowerShell 5.1 reads a BOM-less .ps1 as
#   ANSI, so Chinese text here would be mojibake.  User-facing Chinese stays
#   in scripts/start-panel.ps1 / scripts/deny-rcon-25575-in.ps1 (UTF-8 + BOM).
#
# Contract (both functions are pure: they touch no network, no firewall, no
# process table):
#   Read-RconBinding      -PropertiesPath <path>       -> binding facts
#   Resolve-RconExposureGate -Enabled -BindAll -VerifyExitCode [-Facts] -> verdict
# ============================================================================

# ----------------------------------------------------------------------------
# Read-RconBinding
#   Parses server/server.properties (key=value, '#'/'!' comments, blank lines).
#   Returns an object with:
#     Enabled : bool  (enable-rcon == 'true'; Minecraft default is false)
#     Port    : int   (rcon.port; 0 when absent/invalid)
#     BindAll : bool  (server-ip is empty => Paper binds every interface)
#     Known   : bool  (false = the file is missing/unreadable, or a value made
#                      the binding unparseable => the caller must say so
#                      instead of pretending "not exposed")
#     Exists  : bool
#     Reason  : string ('' when nothing is wrong; otherwise a readable,
#                       actionable explanation of the UNKNOWN part)
#   Deliberately does NOT decide safety: a missing file returns Enabled=$false
#   AND Known=$false AND a non-empty Reason, so no caller can mistake "I could
#   not read it" for "it is off".
# ----------------------------------------------------------------------------
function Read-RconBinding {
    param(
        [Parameter(Mandatory = $true)][string]$PropertiesPath
    )

    $facts = [ordered]@{
        Enabled = $false
        Port    = 0
        BindAll = $true
        Known   = $false
        Exists  = $false
        Reason  = ''
    }

    if (-not (Test-Path -LiteralPath $PropertiesPath -PathType Leaf)) {
        $facts.Reason = ("server.properties not found at '$PropertiesPath'. RCON state is UNKNOWN (not 'disabled'). " +
                         "Run scripts/provision.ps1 to generate it, or check the path.")
        return [pscustomobject]$facts
    }

    $facts.Exists = $true

    $lines = @()
    try {
        # -Encoding UTF8 also accepts BOM-less ASCII, which is what
        # server.properties is in practice.
        $lines = @(Get-Content -LiteralPath $PropertiesPath -Encoding UTF8 -ErrorAction Stop)
    }
    catch {
        $facts.Reason = ("server.properties exists at '$PropertiesPath' but cannot be read (" +
                         $_.Exception.Message + "). RCON state is UNKNOWN (not 'disabled').")
        return [pscustomobject]$facts
    }

    $sawEnable = $false
    $sawIp     = $false
    $sawPort   = $false
    $badPort   = $false

    foreach ($line in $lines) {
        if ($null -eq $line) { continue }
        $text = ([string]$line).Trim()
        if ($text -eq '') { continue }
        if ($text.StartsWith('#') -or $text.StartsWith('!')) { continue }
        $eq = $text.IndexOf('=')
        if ($eq -lt 1) { continue }
        $key = $text.Substring(0, $eq).Trim()
        $val = $text.Substring($eq + 1).Trim()

        switch ($key.ToLowerInvariant()) {
            'enable-rcon' {
                $sawEnable = $true
                # Anything other than a literal 'true' means "not enabled",
                # which is what Minecraft itself does.
                $facts.Enabled = ($val.ToLowerInvariant() -eq 'true')
            }
            'server-ip' {
                $sawIp = $true
                $facts.BindAll = ($val -eq '')
            }
            'rcon.port' {
                $sawPort = $true
                $n = 0
                if ([int]::TryParse($val, [ref]$n) -and $n -gt 0 -and $n -le 65535) {
                    $facts.Port = $n
                }
                else {
                    $badPort = $true
                    $facts.Port = 0
                }
            }
            default { }
        }
    }

    if (-not $sawIp) {
        # Minecraft default: server-ip= (empty) => bind every interface.
        $facts.BindAll = $true
    }

    if ($badPort) {
        $facts.Reason = ("rcon.port is not a valid port (1-65535). " +
                         "RCON binding is UNKNOWN; fix rcon.port in server.properties.")
        return [pscustomobject]$facts
    }

    # Everything we need was readable: the values are trustworthy even when a
    # key is absent (the Minecraft defaults are what we just applied).
    $facts.Known = $true
    if (-not $sawEnable) {
        $facts.Reason = 'enable-rcon is absent from server.properties: RCON is disabled by the Minecraft default.'
    }
    if (-not $sawPort) {
        $facts.Reason = 'rcon.port is absent from server.properties: assuming the Minecraft default 25575.'
        $facts.Port = 25575
    }
    return [pscustomobject]$facts
}

# ----------------------------------------------------------------------------
# Resolve-RconExposureGate
#   -Enabled        : RCON is switched on in server.properties
#   -BindAll        : server-ip is empty (Paper binds 0.0.0.0)
#   -VerifyExitCode : exit code of `deny-rcon-25575-in.ps1 -Verify`
#                     0 effective / 1 missing / 2 malformed / 3 not effective
#                     on the current network / 4 undecidable
#   -Facts          : optional extra facts.  Recognised today:
#                       BindingKnown = $false  -> server.properties could not be
#                       read, so "RCON is off" was never established.
#                       ActiveProfiles -> informational only (echoed in hints).
#   Returns { Action = 'ok'|'block'; Reasons = @(); Hints = @(); VerifyExitCode }
#
#   Rule table (the frozen design, docs/audit-r7/00-fix-plan.md section 2.1):
#     not enabled                  -> ok
#     enabled + bindAll == $false  -> ok      (already narrowed to one NIC)
#     enabled + bindAll == $true   -> ok ONLY for VerifyExitCode 0
#                                     1/2/3/4 -> block, each with a reason
#   Anything else (null, '', 'abc', 7) means "could not decide" and blocks.
#   Undecidable is NEVER ok -- that is the whole point of this item.
# ----------------------------------------------------------------------------
# Read one optional fact from either a hashtable/ordered dictionary or an
# object (ConvertFrom-Json output).  Hashtable keys are NOT visible through
# PSObject.Properties, which is exactly the trap that would silently drop
# BindingKnown and let "unknown" pass as "ok".
function Get-RconFact {
    param($Facts, [string]$Name, $Default = $null)
    if ($null -eq $Facts) { return $Default }
    if ($Facts -is [System.Collections.IDictionary]) {
        if ($Facts.Contains($Name)) { return $Facts[$Name] }
        return $Default
    }
    $prop = $Facts.PSObject.Properties[$Name]
    if ($null -ne $prop) { return $prop.Value }
    return $Default
}

function Resolve-RconExposureGate {
    param(
        [bool]$Enabled = $true,
        [bool]$BindAll = $true,
        $VerifyExitCode = $null,
        $Facts = $null
    )

    $reasons = New-Object System.Collections.ArrayList
    $hints   = New-Object System.Collections.ArrayList

    # --- normalise the facts we were given (defensive: callers may pass $null,
    #     '', a string, or nothing at all) -----------------------------------
    $bindingKnown = $true
    $activeProfiles = @()
    $bindingKnownFact = Get-RconFact -Facts $Facts -Name 'BindingKnown'
    if ($null -ne $bindingKnownFact) { $bindingKnown = [bool]$bindingKnownFact }
    $activeProfilesFact = Get-RconFact -Facts $Facts -Name 'ActiveProfiles'
    if ($null -ne $activeProfilesFact) { $activeProfiles = @($activeProfilesFact) }

    # NEVER let $null become 0: [int]$null -eq 0 and 0 means "effective", which
    # would turn "we could not run the check" into "you are protected".
    $code = -1
    $codeText = 'not run'
    if ($null -ne $VerifyExitCode) {
        $codeText = [string]$VerifyExitCode
        try { $code = [int]$VerifyExitCode } catch { $code = -1 }
    }

    $profileNote = ''
    if ($activeProfiles.Count -gt 0) {
        $profileNote = ' Active network profile(s): ' + ($activeProfiles -join ', ') + '.'
    }

    $hintRunVerify = ('Run: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/deny-rcon-25575-in.ps1 -Verify ' +
                      '(exit 0 = effective, 1 = missing, 2 = wrong shape, 3 = not effective here, 4 = undecidable).')
    $hintInstall = ('Double-click the repo-root "tighten RCON" .bat once (it runs scripts/deny-rcon-25575-in.ps1 ' +
                    'elevated, is idempotent: delete + add + read back).')
    $hintDisable = 'Or set enable-rcon=false in server/server.properties and restart (the bot then loses RCON shutdown).'

    if (-not $bindingKnown) {
        # The properties file could not be read => we cannot claim "RCON is off".
        if ($code -eq 0) {
            [void]$reasons.Add('server.properties could not be read, so the RCON binding is UNKNOWN; ' +
                               'however the inbound block rule for TCP 25575 is verified effective, so the port is covered.')
            return [pscustomobject]@{
                Action = 'ok'; Reasons = @($reasons); Hints = @(); VerifyExitCode = $code
            }
        }
        [void]$reasons.Add("server.properties could not be read, so whether RCON listens on 25575 is UNKNOWN, " +
                           "and the firewall rule is NOT verified effective (verify exit=$codeText). " +
                           "Unknown exposure + no verified firewall = NOT protected.")
        [void]$hints.Add('Run scripts/provision.ps1 to generate server/server.properties (it also sets a random rcon.password).')
        [void]$hints.Add($hintInstall)
        [void]$hints.Add($hintRunVerify)
        [void]$hints.Add($hintDisable)
        return [pscustomobject]@{
            Action = 'block'; Reasons = @($reasons); Hints = @($hints); VerifyExitCode = $code
        }
    }

    if (-not $Enabled) {
        [void]$reasons.Add('enable-rcon is not true: nothing listens on the RCON port, so there is nothing to protect.')
        return [pscustomobject]@{
            Action = 'ok'; Reasons = @($reasons); Hints = @(); VerifyExitCode = $code
        }
    }

    if (-not $BindAll) {
        [void]$reasons.Add('enable-rcon is true but server-ip is set, so RCON is bound to a single interface ' +
                           '(not 0.0.0.0); the firewall rule is not required for this configuration.')
        return [pscustomobject]@{
            Action = 'ok'; Reasons = @($reasons); Hints = @(); VerifyExitCode = $code
        }
    }

    if ($code -eq 0) {
        [void]$reasons.Add('enable-rcon=true and server-ip is empty (Paper binds 0.0.0.0), and the inbound block ' +
                           'rule for TCP 25575 is verified effective on the current network.')
        return [pscustomobject]@{
            Action = 'ok'; Reasons = @($reasons); Hints = @(); VerifyExitCode = $code
        }
    }

    $exposure = 'enable-rcon=true and server-ip is empty, so Paper binds RCON to 0.0.0.0:25575 (reachable from other hosts).'

    switch ($code) {
        1 {
            [void]$reasons.Add($exposure + ' The inbound block rule "deny-rcon-25575-in" does NOT exist ' +
                               '(verify exit=1): TCP 25575 is currently reachable from the LAN/Internet.')
            [void]$hints.Add($hintInstall)
        }
        2 {
            [void]$reasons.Add($exposure + ' The inbound block rule exists but its shape is wrong (verify exit=2): ' +
                               'it must be Enabled + Inbound + Block + TCP + local port 25575 + Profile covering ' +
                               'Domain, Private and Public. A rule that is disabled, outbound, wrong-port or ' +
                               'Domain-only blocks nothing on Wi-Fi.')
            [void]$hints.Add('Re-run the same installer (it deletes and re-adds the rule), then re-check with -Verify.')
        }
        3 {
            [void]$reasons.Add($exposure + ' The rule exists and its shape is correct, but it is NOT effective on ' +
                               'the network profile(s) this machine is attached to right now (verify exit=3): ' +
                               'Windows Firewall is disabled for an active profile, or the rule does not apply to it.' +
                               $profileNote)
            [void]$hints.Add('Enable Windows Firewall for the active profile(s) (needs admin), e.g.: ' +
                             'Set-NetFirewallProfile -Profile Public -Enabled True  ' +
                             '(use the profile name(s) printed by -Verify), then re-run -Verify.')
        }
        4 {
            [void]$reasons.Add($exposure + ' The firewall self-check could not decide (verify exit=4): no active ' +
                               'network profile was reported, or Get-NetConnectionProfile / Get-NetFirewallRule is ' +
                               'unavailable. Undecidable is treated as NOT protected.' + $profileNote)
            [void]$hints.Add($hintRunVerify)
        }
        default {
            [void]$reasons.Add($exposure + " The firewall self-check returned no usable verdict (verify exit=$codeText). " +
                               'A self-check that did not run is not evidence of protection.')
            [void]$hints.Add($hintRunVerify)
            [void]$hints.Add($hintInstall)
        }
    }

    [void]$hints.Add($hintDisable)
    return [pscustomobject]@{
        Action = 'block'; Reasons = @($reasons); Hints = @($hints); VerifyExitCode = $code
    }
}

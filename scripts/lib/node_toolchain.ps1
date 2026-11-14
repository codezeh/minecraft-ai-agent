# ============================================================================
# node_toolchain.ps1 -- find the Node.js runtime the panel actually needs
#                       (R7 item 5: kill the hardcoded 'D:\Node\node.exe')
#
# Why this file exists:
#   scripts/start-panel.ps1 used to do `$node = 'D:\Node\node.exe'`.  That is
#   one developer's machine baked into a repo: on any other machine the panel
#   either refused to start or -- worse -- started some random `node.exe`
#   without ever checking it is new enough for the code in mindcraft/.
#   Resolution is now an ordered candidate list plus a real version probe:
#       MC_NODE_EXE (explicit override)
#       -> `node` on PATH (Get-Command)
#       -> <root>\.tools\node*\node.exe   (the provisioned layout)
#       -> <root>\.tools\node.exe
#   The first candidate that EXISTS and reports major >= MinMajor wins.  If a
#   candidate exists but reports an old version, it is skipped WITH a reason
#   instead of being used.
#
#   ASCII only on purpose: Windows PowerShell 5.1 reads a BOM-less .ps1 as
#   ANSI, so Chinese text here would be mojibake.  User-facing Chinese lives in
#   scripts/start-panel.ps1 (UTF-8 + BOM).
#
#   Get-NodeCandidates touches nothing but the filesystem path list (no process
#   is started), so ops-regression can test the ordering offline.  Only
#   Resolve-NodeExe executes `node --version` -- that is the actual check.
# ============================================================================

# Normalise a path so the same file is never listed twice under two spellings.
function ConvertTo-NodeFullPath {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return '' }
    $p = $Path.Trim().Trim('"')
    try {
        if (-not [System.IO.Path]::IsPathRooted($p)) {
            $p = [System.IO.Path]::GetFullPath((Join-Path (Get-Location).Path $p))
        }
        else {
            $p = [System.IO.Path]::GetFullPath($p)
        }
    }
    catch { }
    return $p
}

# ----------------------------------------------------------------------------
# Get-NodeCandidates -Root <repo root> [-Override <path>]
#   Ordered candidate list, most explicit first.  Pure path logic: it does not
#   start node and it does not care whether a path exists (Resolve-NodeExe
#   filters by existence), so the order itself is testable offline.
# ----------------------------------------------------------------------------
function Get-NodeCandidates {
    param(
        [Parameter(Mandatory = $true)][string]$Root,
        [string]$Override = ''
    )

    $candidates = New-Object System.Collections.ArrayList
    $seen = New-Object System.Collections.ArrayList

    function Add-Candidate {
        param([string]$Path)
        $full = ConvertTo-NodeFullPath -Path $Path
        if ($full -eq '') { return }
        foreach ($s in $seen) { if ([string]::Equals($s, $full, [StringComparison]::OrdinalIgnoreCase)) { return } }
        [void]$seen.Add($full)
        [void]$candidates.Add($full)
    }

    # 1) explicit override (MC_NODE_EXE) -- the escape hatch for machines whose
    #    Node lives somewhere PATH does not cover.
    if (-not [string]::IsNullOrWhiteSpace($Override)) { Add-Candidate -Path $Override }

    # 2) `node` on PATH.
    $cmd = $null
    try {
        $cmd = Get-Command -Name 'node' -CommandType Application -ErrorAction SilentlyContinue |
               Select-Object -First 1
    }
    catch { $cmd = $null }
    if ($null -ne $cmd -and $cmd.Path) { Add-Candidate -Path $cmd.Path }

    # 3) provisioned layout: <root>\.tools\node*\node.exe, then <root>\.tools\node.exe
    $tools = Join-Path $Root '.tools'
    if (Test-Path -LiteralPath $tools -PathType Container) {
        $dirs = @()
        try {
            $dirs = @(Get-ChildItem -LiteralPath $tools -Directory -ErrorAction SilentlyContinue |
                      Where-Object { $_.Name -like 'node*' } |
                      Sort-Object Name)
        }
        catch { $dirs = @() }
        foreach ($d in $dirs) { Add-Candidate -Path (Join-Path $d.FullName 'node.exe') }
        $flat = Join-Path $tools 'node.exe'
        if (Test-Path -LiteralPath $flat -PathType Leaf) { Add-Candidate -Path $flat }
    }

    return @($candidates.ToArray())
}

# Where did a candidate come from?  Used for the one-line diagnostic the panel
# prints before it starts anything ("which node is this and why").
function Get-NodeCandidateSource {
    param(
        [string]$Path,
        [string]$Root = '',
        [string]$Override = ''
    )
    $full = ConvertTo-NodeFullPath -Path $Path
    $ov = ConvertTo-NodeFullPath -Path $Override
    if ($ov -ne '' -and [string]::Equals($ov, $full, [StringComparison]::OrdinalIgnoreCase)) {
        return 'MC_NODE_EXE'
    }
    if ($Root -ne '') {
        $tools = ConvertTo-NodeFullPath -Path (Join-Path $Root '.tools')
        if ($tools -ne '' -and $full.StartsWith($tools, [StringComparison]::OrdinalIgnoreCase)) {
            return '.tools'
        }
    }
    return 'PATH'
}

# ----------------------------------------------------------------------------
# Resolve-NodeExe -Root <repo root> [-Override <path>] [-MinMajor 22]
#   Returns { Ok; Path; Source; Version; Major; Reason }
#     Ok      : $true only for an existing executable reporting major >= MinMajor
#     Version : raw "v24.16.0" text that node printed
#     Reason  : '' when Ok; otherwise an actionable sentence (what to install /
#               which environment variable to set).  Never empty on failure:
#               "no node" must never look like "node is fine".
# ----------------------------------------------------------------------------
function Resolve-NodeExe {
    param(
        [Parameter(Mandatory = $true)][string]$Root,
        [string]$Override = '',
        [int]$MinMajor = 22
    )

    $installHint = ("Install Node.js $MinMajor+ and add it to PATH, or set the environment variable " +
                    'MC_NODE_EXE to the full path of node.exe.')

    $candidates = @(Get-NodeCandidates -Root $Root -Override $Override)
    $tried = New-Object System.Collections.ArrayList
    $tooOld = New-Object System.Collections.ArrayList
    $unusable = New-Object System.Collections.ArrayList

    if ($candidates.Count -eq 0) {
        return [pscustomobject]@{
            Ok      = $false
            Path    = ''
            Source  = ''
            Version = ''
            Major   = -1
            Reason  = ('No node.exe candidate was found (MC_NODE_EXE is not set, "node" is not on PATH, ' +
                       "and $Root\.tools has no node). " + $installHint)
        }
    }

    foreach ($c in $candidates) {
        [void]$tried.Add($c)
        if (-not (Test-Path -LiteralPath $c -PathType Leaf)) { continue }

        $version = ''
        try {
            $raw = & $c --version 2>$null
            if ($null -ne $raw) { $version = ([string]($raw | Select-Object -First 1)).Trim() }
        }
        catch {
            [void]$unusable.Add("$c (cannot be executed: " + $_.Exception.Message + ')')
            continue
        }
        if ($version -eq '') {
            [void]$unusable.Add("$c (ran but printed no version)")
            continue
        }

        $m = [regex]::Match($version, '^v?(\d+)\.')
        if (-not $m.Success) {
            [void]$unusable.Add("$c (unparseable version '$version')")
            continue
        }
        $major = [int]$m.Groups[1].Value

        if ($major -ge $MinMajor) {
            return [pscustomobject]@{
                Ok      = $true
                Path    = $c
                Source  = (Get-NodeCandidateSource -Path $c -Root $Root -Override $Override)
                Version = $version
                Major   = $major
                Reason  = ''
            }
        }
        [void]$tooOld.Add("$c (reports $version, needs major >= $MinMajor)")
    }

    $detail = New-Object System.Collections.ArrayList
    if ($tooOld.Count -gt 0) { [void]$detail.Add('Too old: ' + ($tooOld -join '; ') + '.') }
    if ($unusable.Count -gt 0) { [void]$detail.Add('Not usable: ' + ($unusable -join '; ') + '.') }
    if ($tooOld.Count -eq 0 -and $unusable.Count -eq 0) {
        [void]$detail.Add('None of the candidate paths exists: ' + ($tried -join '; ') + '.')
    }

    return [pscustomobject]@{
        Ok      = $false
        Path    = ''
        Source  = ''
        Version = ''
        Major   = -1
        Reason  = (($detail -join ' ') + ' ' + $installHint)
    }
}

# ----------------------------------------------------------------------------
# Get-NpmCliPath -NodeExe <path>
#   The panel runs npm as `& <node> <npm-cli.js> ci`, so it needs the JS entry
#   point -- not the npm.cmd shim (which node cannot execute).  Look first next
#   to the resolved node.exe, then at whatever `npm` PATH resolves to (and, when
#   that is a .cmd/.ps1 shim, at the npm-cli.js beside it).
#   Returns a usable .js path, or $null (the caller then prints the manual
#   `npm ci` instruction -- never a fake success).
# ----------------------------------------------------------------------------
function Get-NpmCliPath {
    param([string]$NodeExe = '')

    $candidates = New-Object System.Collections.ArrayList

    if (-not [string]::IsNullOrWhiteSpace($NodeExe)) {
        $dir = ''
        try { $dir = Split-Path -Parent (ConvertTo-NodeFullPath -Path $NodeExe) } catch { $dir = '' }
        if ($dir) {
            [void]$candidates.Add((Join-Path $dir 'node_modules\npm\bin\npm-cli.js'))
        }
    }

    $npm = $null
    try {
        $npm = Get-Command -Name 'npm' -CommandType Application -ErrorAction SilentlyContinue |
               Select-Object -First 1
    }
    catch { $npm = $null }
    if ($null -ne $npm -and $npm.Path) {
        $npmPath = ConvertTo-NodeFullPath -Path $npm.Path
        if ($npmPath -match '\.js$') {
            [void]$candidates.Add($npmPath)
        }
        $npmDir = Split-Path -Parent $npmPath
        if ($npmDir) {
            [void]$candidates.Add((Join-Path $npmDir 'node_modules\npm\bin\npm-cli.js'))
        }
        [void]$candidates.Add($npmPath)
    }

    foreach ($c in $candidates) {
        if ([string]::IsNullOrWhiteSpace($c)) { continue }
        if (Test-Path -LiteralPath $c -PathType Leaf) {
            try { return (Resolve-Path -LiteralPath $c).Path } catch { return $c }
        }
    }
    return $null
}

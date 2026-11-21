# ============================================================================
# server_proc.ps1 -- "is this java process OUR server?"  (single owner, P2-7)
#
# Criterion (same as start-panel.ps1's Get-ServerJava): the command line must
# contain the canonical absolute path <root>\data\server\server.jar.  Other MC
# installs and plain Java apps must NOT match.  No I/O at import time; the
# process table is injectable so scripts/tests/ops-regression.mjs can feed
# fixtures and call the predicate directly.
# ASCII only on purpose: Windows PowerShell 5.1 reads BOM-less .ps1 as ANSI.
# ============================================================================

function ConvertTo-CmdKey {
    param([AllowNull()][string]$Text)
    if (-not $Text) { return '' }
    return $Text.ToLowerInvariant().Replace('/', '\')
}

function Get-ServerJarNeedle {
    param([string]$ProjectRoot)
    if (-not $ProjectRoot) { throw 'Get-ServerJarNeedle: -ProjectRoot is required' }
    $jar = [System.IO.Path]::GetFullPath((Join-Path $ProjectRoot 'data\server\server.jar'))
    return (ConvertTo-CmdKey $jar)
}

function Test-OwnServerCommandLine {
    param([AllowNull()][string]$CommandLine, [string]$ProjectRoot)
    $cmd = ConvertTo-CmdKey $CommandLine
    if (-not $cmd) { return $false }
    $needle = Get-ServerJarNeedle -ProjectRoot $ProjectRoot
    return $cmd.Contains($needle)
}

function Get-OwnServerJava {
    param([string]$ProjectRoot, [object[]]$ProcessTable)
    $own = @()
    if ($null -eq $ProcessTable) {
        $ProcessTable = @(Get-CimInstance -ClassName Win32_Process `
                -Filter "Name='java.exe' OR Name='javaw.exe'" -ErrorAction SilentlyContinue)
    }
    foreach ($p in @($ProcessTable)) {
        if ($null -eq $p) { continue }
        $cl = $null
        try { $cl = [string]$p.CommandLine } catch { $cl = $null }
        if (Test-OwnServerCommandLine -CommandLine $cl -ProjectRoot $ProjectRoot) { $own += $p }
    }
    return $own
}

function Test-FileExclusivelyHeld {
    <#
    .SYNOPSIS
      True only when another process genuinely holds the file open.
    .DESCRIPTION
      Probes with Read + FileShare.None:
        open succeeds            -> nobody holds it
        UnauthorizedAccessException -> permission problem, NOT a lock
        anything else (IO/sharing) -> really held
      Do NOT probe with ReadWrite: hardened data dirs deny write, and that denial
      masquerades as "locked" (it made backup-world.ps1 refuse every cold backup
      once the world paths were finally resolved). Shared here so restore-drill
      and backup-world can use one criterion.
    #>
    param([Parameter(Mandatory)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    try {
        $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)
        $fs.Dispose()
        return $false
    } catch [System.UnauthorizedAccessException] {
        return $false
    } catch {
        return $true
    }
}

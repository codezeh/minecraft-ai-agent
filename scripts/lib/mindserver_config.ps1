function Get-MindserverPort {
    param(
        [Parameter(Mandatory)][string]$Root,
        [Parameter(Mandatory)][string]$Node
    )
    $reader = Join-Path $Root 'mindcraft/tools/mindserver_endpoint.mjs'
    $output = & $Node $reader --port
    if ($LASTEXITCODE -ne 0) { throw 'Cannot read the mindserver port. Check MINDSERVER_PORT and settings.js.' }
    $port = 0
    if (-not [int]::TryParse(($output | Out-String).Trim(), [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
        throw 'The mindserver config reader returned an invalid port.'
    }
    return $port
}

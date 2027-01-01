$ErrorActionPreference = 'Stop'
$root = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
. (Join-Path $root 'scripts/lib/logged_process.ps1')
$directory = Join-Path ([System.IO.Path]::GetTempPath()) ('logged process ' + [guid]::NewGuid().ToString('N'))
$full = [System.IO.Path]::GetFullPath($directory)
if (-not $full.StartsWith([System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()), [System.StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid test directory' }
New-Item -ItemType Directory -Path $directory | Out-Null
$oldBytes = $env:MC_LOG_MAX_BYTES
$oldKeep = $env:MC_LOG_KEEP
try {
    $env:MC_LOG_MAX_BYTES = '32'
    $env:MC_LOG_KEEP = '2'
    $node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $stdout = Join-Path $directory 'stdout.log'
    $stderr = Join-Path $directory 'stderr.log'
    $code = 'process.stdout.write("x".repeat(200));process.stderr.write("quote & space");process.exitCode=7;'
    $process = Start-LoggedProcess -Root $root -Node $node -Executable $node -Arguments @('-e', $code) -StdoutPath $stdout -StderrPath $stderr -WorkingDirectory $directory
    if (-not $process.WaitForExit(15000)) { Stop-Process -Id $process.Id; throw 'Logger process timed out' }
    if ($process.ExitCode -ne 7) { throw "Unexpected child exit $($process.ExitCode)" }
    if ((Get-Content -LiteralPath $stderr -Raw) -ne 'quote & space') { throw 'Arguments were not preserved' }
    $files = @(Get-ChildItem -LiteralPath $directory -File -Filter 'stdout.log*')
    if ($files.Count -gt 3 -or @($files | Where-Object { $_.Length -gt 32 }).Count) { throw 'Logs exceeded their retention limits' }
    Write-Output 'PASS PowerShell logging preserves arguments, paths with spaces and bounded output'
} finally {
    $env:MC_LOG_MAX_BYTES = $oldBytes
    $env:MC_LOG_KEEP = $oldKeep
    Remove-Item -LiteralPath $full -Recurse -Force
}

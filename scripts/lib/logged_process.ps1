function Start-LoggedProcess {
    param(
        [Parameter(Mandatory)][string]$Root,
        [Parameter(Mandatory)][string]$Node,
        [Parameter(Mandatory)][string]$Executable,
        [string[]]$Arguments = @(),
        [Parameter(Mandatory)][string]$StdoutPath,
        [Parameter(Mandatory)][string]$StderrPath,
        [Parameter(Mandatory)][string]$WorkingDirectory
    )
    $runner = Join-Path $Root 'mindcraft/tools/run_logged_process.mjs'
    if (-not (Test-Path -LiteralPath $runner)) { throw 'The rotating process logger is missing.' }
    $config = @{ stdout = $StdoutPath; stderr = $StderrPath; executable = $Executable; arguments = @($Arguments) } | ConvertTo-Json -Depth 5 -Compress
    $encoded = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($config))
    return Start-Process -FilePath $Node -ArgumentList @(('"' + $runner + '"'), '--base64', $encoded) -WorkingDirectory $WorkingDirectory -WindowStyle Hidden -PassThru
}

$ErrorActionPreference = 'Stop'
$repo = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
. (Join-Path $repo 'scripts/lib/repo_paths.ps1')
$source = Get-Content -LiteralPath (Join-Path $repo 'scripts/verify-world-backup.ps1') -Raw -Encoding UTF8
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$parseErrors)
$statement = $ast.Find({
    param($node)
    $node -is [System.Management.Automation.Language.IfStatementAst] -and
    $node.Extent.Text.StartsWith('if ($manifest.worldDimensions -and')
}, $true)
if (-not $statement) { throw 'World dimension verifier was not found' }
$script:problems = [System.Collections.Generic.List[string]]::new()
$script:warnings = [System.Collections.Generic.List[string]]::new()
function Ok([string]$Name, [string]$Detail = '') {}
function Warn([string]$Name, [string]$Detail = '') { $script:warnings.Add("$Name $Detail") }
function Bad([string]$Name, [string]$Detail = '') { $script:problems.Add("$Name $Detail") }
$worldDimLogical = [ordered]@{ world = 'serverWorld'; world_nether = 'serverWorldNether'; world_the_end = 'serverWorldEnd' }
$root = $repo
$zipByLeaf = @{ world = 'fixture-world.zip' }
$entries = @()
$manifest = [pscustomobject]@{
    worldDimensions = @([pscustomobject]@{
        name = 'world'; logicalName = 'serverWorld'; required = $true; included = $true
        absolute = Get-RepoPath 'serverWorld' -Root $repo
    })
}
$block = [scriptblock]::Create($statement.Extent.Text)
. $block
if ($script:problems.Count) { throw 'The original-root control case failed' }
Write-Output 'PASS backup from the current data root verifies'
$manifest.worldDimensions[0].absolute = 'D:\another-machine\data\server\world'
. $block
if ($script:problems.Count) { throw "A relocated backup was rejected $($script:problems -join ', ')" }
if ($script:warnings.Count -eq 0) { throw 'The source-path difference must remain visible' }
Write-Output 'PASS a relocated backup verifies with a source-path warning'
$script:problems.Clear()
$manifest.worldDimensions[0].logicalName = 'wrongLayout'
. $block
if ($script:problems.Count -eq 0) { throw 'An invalid logical layout was accepted' }
Write-Output 'PASS invalid logical layouts remain rejected'
$script:problems.Clear()
$manifest.worldDimensions[0].logicalName = 'serverWorld'
$zipByLeaf.Clear()
. $block
if ($script:problems.Count -eq 0) { throw 'A missing world archive was accepted' }
Write-Output 'PASS missing world archives remain rejected'

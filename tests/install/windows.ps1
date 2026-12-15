# Run with Windows PowerShell 5.1. Native stderr under Stop is the behavior
# behind the first-time pairing fix in 793d76e.
$ErrorActionPreference = 'Stop'

# Exercise the actual post-install commands without downloading, replacing
# executables, or touching the user PATH. Fail if the boundary moves.
$source = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\..\scripts\install.ps1') -Raw
$marker = '$WebacpExe = Join-Path $WebacpDir ''webacp.exe'''
$at = $source.IndexOf($marker, [StringComparison]::Ordinal)
if ($at -lt 0) { throw 'Could not locate the post-install commands' }
$finish = [ScriptBlock]::Create($source.Substring($at + $marker.Length))

$root = Join-Path ([IO.Path]::GetTempPath()) ('webacp test ' + [Guid]::NewGuid())
$WebacpExe = Join-Path $root 'webacp.cmd'
$query = Join-Path $root 'query.cmd'
$xml = Join-Path $root 'task.xml'
$log = Join-Path $root 'calls.log'

function Test-WebacpInstall {
    param([string]$Name, [string]$Task, [string]$WebacpPair, [string]$WebacpRelay, [string[]]$Expected)
    Remove-Item -LiteralPath $xml, $log -ErrorAction SilentlyContinue
    if ($Task) { Set-Content -LiteralPath $xml -Value $Task -Encoding Ascii }
    # Scoped to this invocation. No real scheduled task is queried or changed.
    Set-Alias -Name schtasks -Value $query -Scope Local
    . $finish
    if ($ErrorActionPreference -ne 'Stop') { throw 'Task lookup left error handling disabled' }
    $calls = @(Get-Content -LiteralPath $log)
    $wanted = @('--version', 'speech auto', 'schtasks /Query /TN webacp /XML') + $Expected
    if (($calls -join '|') -cne ($wanted -join '|')) {
        throw "$Name failed. Expected [$wanted], got [$calls]"
    }
    Write-Host "PASS  $Name"
}

New-Item -ItemType Directory -Path $root | Out-Null
try {
    Set-Content -LiteralPath $WebacpExe -Encoding Ascii -Value @'
@echo off
>>"%~dp0calls.log" echo %*
if "%1"=="speech" exit /b 7
exit /b 0
'@
    Set-Content -LiteralPath $query -Encoding Ascii -Value @'
@echo off
>>"%~dp0calls.log" echo schtasks %*
if exist "%~dp0task.xml" type "%~dp0task.xml"
if exist "%~dp0task.xml" exit /b 0
echo Task not found 1>&2
exit /b 1
'@
    Test-WebacpInstall -Name 'Missing task still pairs through the chosen relay' `
        -WebacpPair 'K7QM-2XPD' -WebacpRelay 'wss://relay.example' -Expected @('pair K7QM-2XPD --relay wss://relay.example')
    Test-WebacpInstall -Name 'Another installation is left alone without a pairing code' `
        -Task '<Command>C:\other\webacp.cmd</Command>' -Expected @()
    Test-WebacpInstall -Name 'Matching task restarts before pairing regardless of path case' `
        -Task ('<Arguments>"' + $WebacpExe.ToUpperInvariant() + '" up</Arguments>') `
        -WebacpPair 'K7QM-2XPD' -Expected @('service install', 'pair K7QM-2XPD')
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force
}

# webacp installer for Windows (x86-64; ARM64 runs it under emulation).
#
#   irm "https://webacp.dev/install.ps1?pair=<code>" | iex
#
# webacp.dev (or a self-hosted relay) serves this file with the values below
# filled in: the GitHub repository the binaries come from, the relay's
# address, and the pairing code from the web page. Without a code it only
# installs.
# Installs into %LOCALAPPDATA%\webacp\bin and adds it to your PATH; no
# administrator rights needed.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$WebacpRepo  = if ($env:WEBACP_REPO)  { $env:WEBACP_REPO }  else { '__WEBACP_REPO__' }
$WebacpRelay = if ($env:WEBACP_RELAY) { $env:WEBACP_RELAY } else { '__WEBACP_RELAY__' }
$WebacpPair  = if ($env:WEBACP_PAIR)  { $env:WEBACP_PAIR }  else { '__WEBACP_PAIR__' }
if ($WebacpRepo.StartsWith('__'))  { $WebacpRepo = '' }
if ($WebacpRelay.StartsWith('__')) { $WebacpRelay = '' }
if ($WebacpPair.StartsWith('__'))  { $WebacpPair = '' }

if ($env:WEBACP_DOWNLOAD_BASE) {
    $WebacpBase = $env:WEBACP_DOWNLOAD_BASE
} elseif ($WebacpRepo) {
    $WebacpBase = "https://github.com/$WebacpRepo/releases/latest/download"
} else {
    throw 'webacp: this relay does not say where to download webacp from (GITHUB_REPO is not set)'
}
if (-not [Environment]::Is64BitOperatingSystem) { throw 'webacp: a 64-bit Windows is required' }

$WebacpTarget = 'x86_64-pc-windows-msvc'
$WebacpArchive = "webacp-$WebacpTarget.zip"
$WebacpDir = Join-Path $env:LOCALAPPDATA 'webacp\bin'
$WebacpTmp = Join-Path ([IO.Path]::GetTempPath()) ("webacp-" + [Guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $WebacpDir, $WebacpTmp | Out-Null
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Write-Host "Downloading webacp ($WebacpTarget)..."
    Invoke-WebRequest "$WebacpBase/$WebacpArchive" -OutFile (Join-Path $WebacpTmp $WebacpArchive) -UseBasicParsing
    Invoke-WebRequest "$WebacpBase/$WebacpArchive.sha256" -OutFile (Join-Path $WebacpTmp "$WebacpArchive.sha256") -UseBasicParsing
    $expected = ((Get-Content (Join-Path $WebacpTmp "$WebacpArchive.sha256") -Raw).Trim() -split '\s+')[0].ToLower()
    $actual = (Get-FileHash (Join-Path $WebacpTmp $WebacpArchive) -Algorithm SHA256).Hash.ToLower()
    if ($expected -notmatch '^[0-9a-f]{64}$' -or $expected -ne $actual) { throw 'webacp: the download does not match its checksum' }
    Expand-Archive (Join-Path $WebacpTmp $WebacpArchive) -DestinationPath $WebacpTmp -Force
    # A running webacp.exe (the background service) cannot be overwritten,
    # but it can be moved aside.
    $current = Join-Path $WebacpDir 'webacp.exe'
    Get-ChildItem -Path $WebacpDir -Filter 'webacp.old*.exe' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    if (Test-Path $current) {
        $oldName = "webacp.old-$([Guid]::NewGuid().ToString('N').Substring(0, 8)).exe"
        Move-Item $current (Join-Path $WebacpDir $oldName) -Force
    }
    Copy-Item (Join-Path $WebacpTmp 'webacp.exe') $current -Force
} finally {
    Remove-Item $WebacpTmp -Recurse -Force -ErrorAction SilentlyContinue
}

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$parts = @($userPath -split ';' | Where-Object { $_ -ne '' })
if (-not ($parts -contains $WebacpDir)) {
    [Environment]::SetEnvironmentVariable('Path', (($parts + $WebacpDir) -join ';'), 'User')
    $env:Path = "$env:Path;$WebacpDir"
    Write-Host "Added $WebacpDir to your PATH (new terminals pick it up)."
}
$WebacpExe = Join-Path $WebacpDir 'webacp.exe'
Write-Host "Installed $(& $WebacpExe --version) to $WebacpExe"
# Speech (recognition and voices) in this computer's language, downloaded in
# the background when webacp first runs (docs/DESIGN.md §18.6).
try { & $WebacpExe speech auto *> $null } catch { }

# An update: restart the background service on the new version.
# A missing task makes schtasks write to stderr; with the preference above
# that would end the script here (Windows PowerShell 5.1), before the pairing
# below. So this one command runs with errors only reported.
$ErrorActionPreference = 'Continue'
$task = schtasks /Query /TN webacp /XML 2>$null | Out-String
$taskFound = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = 'Stop'
if ($taskFound -and $task.IndexOf($WebacpExe, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
    try {
        & $WebacpExe service install | Out-Null
        Write-Host "Restarted the background service."
    } catch {
        Write-Warning "Could not restart the background service: $_"
    }
}

if (-not $WebacpPair) {
    Write-Host "Next: open https://webacp.dev/app (click Add a computer) or run 'webacp pair <code>'."
    return
}
$WebacpArgs = @('pair', $WebacpPair)
if ($WebacpRelay) { $WebacpArgs += @('--relay', $WebacpRelay) }
& $WebacpExe @WebacpArgs

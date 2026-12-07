# Phase 9 slice 3b: proves, on a disposable GitHub Actions Windows runner, that the desktop NSIS
# installer upgrades a headless install, refuses a newer one, and that its uninstaller cleans up.
#
# NEVER run this on a developer machine. It installs and removes the real headless MSI and the
# desktop app, starts and stops a gateway, and edits the user PATH and HKCU. It refuses to start
# unless GITHUB_ACTIONS=true and RUNNER_OS=Windows.
#
#   windows-upgrade-smoke.ps1 -Setup <desktop *-setup.exe> -Version <desktop x.y.z>
#                             -ExpectedCliVersion <x.y.z of the staged CLI> -Tag <release tag>
#
# -Tag names the release whose MSI and zip are the "headless install" (gh release download, so
# GH_TOKEN must be set). -ExpectedCliVersion is the version of the sidecars staged into the desktop
# build: the tag's version in the PR workflow (a branch build staged with the latest release's zip),
# and the release's own version in release-desktop.yml.
#
# Steps (each asserts and exits non-zero with a message on failure):
#   1. install the tag's MSI per-user;  2. start its gateway, write a data sentinel;
#   3. install the desktop app silently: the MSI is gone, PATH and channel are the desktop's, data
#      survives;  4. reinstall the same version: one PATH entry;  5. uninstall: PATH entry gone,
#      nothing running, data survives;  6. the same over an install.ps1 layout (bin\ files and
#      PATH entry gone, one desktop entry), then uninstall;  7. a headless install reporting
#      99.0.0 is refused and nothing changes.
#
# Windows PowerShell 5.1 compatible. The helper (packages/ui/src-tauri/nsis/nimbus-install-helper.ps1)
# is dot-sourced for its pure functions and its MSI/CLI probes; its phases are never run from here.
param(
  [string]$Setup,
  [string]$Version,
  [string]$ExpectedCliVersion,
  [string]$Tag
)

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') {
  [Console]::Error.WriteLine('windows-upgrade-smoke.ps1 refuses to run: it needs a disposable GitHub Actions Windows runner (GITHUB_ACTIONS=true and RUNNER_OS=Windows), because it installs and removes Nimbus and edits the user PATH and registry.')
  exit 2
}

$ErrorActionPreference = 'Stop'

function Fail {
  param([string]$Message)
  throw "windows-upgrade-smoke: $Message"
}

function Assert-That {
  param([bool]$Condition, [string]$Message)
  if (-not $Condition) { Fail $Message }
  Write-Host "  ok: $Message"
}

foreach ($name in 'Setup', 'Version', 'ExpectedCliVersion', 'Tag') {
  if ([string]::IsNullOrEmpty((Get-Variable -Name $name -ValueOnly))) {
    [Console]::Error.WriteLine("windows-upgrade-smoke: -$name is required")
    exit 2
  }
}
if (-not (Test-Path -LiteralPath $Setup -PathType Leaf)) {
  [Console]::Error.WriteLine("windows-upgrade-smoke: -Setup '$Setup' is not a file")
  exit 2
}
$Setup = (Resolve-Path -LiteralPath $Setup).Path

# The helper's functions. Its own param names ($Phase, $InstallerVersion, $InstDir, $Update) land in
# this scope; nothing below uses those names.
$helperPath = Join-Path $PSScriptRoot '..\..\packages\ui\src-tauri\nsis\nimbus-install-helper.ps1'
. $helperPath

$local = $env:LOCALAPPDATA
$desktopDir = Join-Path $local 'Programs\Nimbus'
$binDir = Join-Path $desktopDir 'bin'
$dataRoot = Join-Path $local 'Nimbus'
$gatewayState = Join-Path $dataRoot 'data\gateway.json'
$arpKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Nimbus'
$upgradeCode = '{7E9F3C2A-1B4D-4E6F-9A8C-2D5E1F0B3C7A}'
$sentinel = Join-Path $dataRoot 'windows-upgrade-smoke-sentinel.txt'
$helperLog = Join-Path $env:TEMP 'nimbus-desktop-install.log'
$tempRoot = $env:RUNNER_TEMP
if ([string]::IsNullOrEmpty($tempRoot)) { $tempRoot = $env:TEMP }
$work = Join-Path $tempRoot 'nimbus-windows-upgrade-smoke'
$msiLog = Join-Path $work 'msi-install.log'
$nimbusNames = @('nimbus-desktop', 'nimbus', 'nimbus-gateway', 'nimbus-sandbox-helper')
$headlessFiles = @('nimbus.exe', 'nimbus-gateway.exe', 'nimbus-sandbox-helper.exe', 'vec0.dll')

function Write-Step { param([string]$Title) Write-Host ''; Write-Host "== $Title" }

# Runs a native command under "Continue" (5.1 turns native stderr into an error under "Stop") and
# fails on a non-zero exit.
function Invoke-Native {
  param([string]$What, [scriptblock]$Block)
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  & $Block | ForEach-Object { Write-Host "    $_" }
  $code = $LASTEXITCODE
  $ErrorActionPreference = $previous
  if ($code -ne 0) { Fail "$What exited $code" }
}

# Starts a program and waits for THAT process only, with a deadline. NSIS installers are GUI
# programs (a bare `& setup.exe /S` returns at once), and Start-Process -Wait waits for every
# descendant too, so a gateway the program left running would hang the step until the job timeout.
function Invoke-Waited {
  param([string]$FilePath, [string[]]$Arguments, [int]$TimeoutSec = 1200)
  Write-Host "  > $FilePath $($Arguments -join ' ')"
  $p = Start-Process -FilePath $FilePath -ArgumentList $Arguments -PassThru
  $null = $p.Handle # caches the handle, or ExitCode reads as null after the process exits
  if (-not $p.WaitForExit($TimeoutSec * 1000)) { Fail "$FilePath did not exit within $TimeoutSec s" }
  $p.WaitForExit()
  Write-Host "  exit $($p.ExitCode)"
  return [int]$p.ExitCode
}

# How many user PATH entries name $Entry (case-insensitive, trailing "\" ignored, raw or expanded).
function Get-UserPathCount {
  param([string]$Entry)
  $raw = Get-UserPathRaw -KeyPath 'HKCU:\Environment'
  return @(([string]$raw) -split ';' | Where-Object { Test-PathSegmentEqual $_ $Entry }).Count
}

function Get-UserChannel { return [Environment]::GetEnvironmentVariable('NIMBUS_DISTRIBUTION_CHANNEL', 'User') }

function Get-ArpValue {
  param([string]$Name)
  if (-not (Test-Path -LiteralPath $arpKey)) { return $null }
  return (Get-Item -LiteralPath $arpKey).GetValue($Name, $null)
}

function Get-NimbusProcesses {
  param([string[]]$WatchDirs)
  $all = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $nimbusNames -contains $_.ProcessName.ToLowerInvariant() })
  if ($null -eq $WatchDirs) { return $all }
  return @($all | Where-Object { Test-NimbusWatchedProcess -ExePath $_.Path -WatchDirs $WatchDirs -Names $nimbusNames })
}

# relative path|length|sha256 of every file under $Dir, recursively, skipping anything under
# $Exclude (empty when $Dir does not exist), for "unchanged" checks.
function Get-DirSnapshot {
  param([string]$Dir, [string]$Exclude)
  if (-not (Test-Path -LiteralPath $Dir -PathType Container)) { return '' }
  $root = (Resolve-Path -LiteralPath $Dir).Path.TrimEnd('\') + '\'
  $skip = $null
  if ($Exclude) { $skip = $Exclude.TrimEnd('\') + '\' }
  $lines = Get-ChildItem -LiteralPath $Dir -File -Force -Recurse |
    Where-Object { $null -eq $skip -or -not $_.FullName.StartsWith($skip, [StringComparison]::OrdinalIgnoreCase) } |
    Sort-Object FullName | ForEach-Object {
      "$($_.FullName.Substring($root.Length))|$($_.Length)|$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash)"
    }
  return (@($lines) -join "`n")
}

# The tag's zip, expanded once: the install.ps1 layout's files.
function Get-HeadlessZipDir {
  $zipDir = Join-Path $work 'zip'
  if (-not (Test-Path -LiteralPath (Join-Path $zipDir 'nimbus.exe') -PathType Leaf)) {
    Invoke-Native 'gh release download (zip)' { gh release download $Tag --repo $env:GITHUB_REPOSITORY --pattern 'nimbus-headless-windows-x64.zip' --dir $work --clobber }
    Expand-Archive -LiteralPath (Join-Path $work 'nimbus-headless-windows-x64.zip') -DestinationPath $zipDir -Force
  }
  return $zipDir
}

# An install.ps1-style install without running install.ps1 (which refuses while the desktop app is
# installed, and whose download and signature steps are not under test): the zip's files in bin\.
function Install-HeadlessScriptLayout {
  $zipDir = Get-HeadlessZipDir
  New-Item -ItemType Directory -Force -Path $binDir | Out-Null
  foreach ($f in $headlessFiles) { Copy-Item -LiteralPath (Join-Path $zipDir $f) -Destination (Join-Path $binDir $f) -Force }
}

# Runs the installed uninstaller silently and asserts it cleaned up.
function Invoke-DesktopUninstall {
  param([string]$SentinelText)
  $uninstaller = ([string](Get-ArpValue 'UninstallString')).Trim().Trim('"')
  if ([string]::IsNullOrEmpty($uninstaller)) { $uninstaller = Join-Path $desktopDir 'uninstall.exe' }
  Assert-That (Test-Path -LiteralPath $uninstaller -PathType Leaf) "the uninstaller $uninstaller exists"
  # _?= keeps the uninstaller in place (else it copies itself to %TEMP% and returns at once); it
  # must be the last argument and is never quoted.
  $code = Invoke-Waited -FilePath $uninstaller -Arguments @('/S', "_?=$desktopDir")
  Assert-That ($code -eq 0) "the uninstaller /S exited 0 (got $code)"
  Assert-That ((Get-UserPathCount $desktopDir) -eq 0) "the user PATH no longer contains $desktopDir"
  Assert-That (@(Get-NimbusProcesses).Count -eq 0) 'no Nimbus process is running'
  Assert-Sentinel $SentinelText
  Assert-That (-not (Test-Path -LiteralPath $arpKey)) 'the desktop uninstall key is gone'
}

# The desktop CLI is the staged one, and the uninstall key names the desktop version.
function Assert-DesktopInstalled {
  $cliVersion = Get-NimbusCliVersion -Cli (Join-Path $desktopDir 'nimbus.exe')
  Assert-That ($cliVersion -eq $ExpectedCliVersion) "$desktopDir\nimbus.exe --version is $ExpectedCliVersion (got '$cliVersion')"
  $displayVersion = Get-ArpValue 'DisplayVersion'
  Assert-That ($displayVersion -eq $Version) "the desktop uninstall key's DisplayVersion is $Version (got '$displayVersion')"
}

function Assert-Sentinel {
  param([string]$Expected)
  Assert-That ((Test-Path -LiteralPath $sentinel -PathType Leaf) -and ([IO.File]::ReadAllText($sentinel) -eq $Expected)) "the data sentinel $sentinel survived"
}

function Invoke-Setup {
  return (Invoke-Waited -FilePath $Setup -Arguments @('/S'))
}

$failed = $false
try {
  Write-Step "preconditions: tag $Tag, desktop $Version, staged CLI $ExpectedCliVersion"
  $tagVersion = $Tag -replace '^v', ''
  foreach ($v in $tagVersion, $Version, $ExpectedCliVersion) {
    Assert-That (Test-NimbusSemver $v) "'$v' is a semver version"
  }
  if ((Compare-NimbusVersion $tagVersion $Version) -gt 0) {
    Fail "the MSI of $Tag ($tagVersion) is newer than the desktop app ($Version), so the installer would refuse it and the upgrade path would not be tested. Build the app at version $tagVersion or newer."
  }
  Assert-That (-not (Test-Path -LiteralPath $arpKey)) 'no desktop app is installed yet'
  Assert-That (@(Get-NimbusMsiProducts -UpgradeCode $upgradeCode).Count -eq 0) 'no headless MSI is installed yet'
  Assert-That (-not (Test-Path -LiteralPath $binDir)) "$binDir does not exist yet"
  New-Item -ItemType Directory -Force -Path $work | Out-Null
  if (Test-Path -LiteralPath $helperLog) { Remove-Item -LiteralPath $helperLog -Force }

  Write-Step "1. install the headless MSI of $Tag per-user"
  Invoke-Native 'gh release download (msi)' { gh release download $Tag --repo $env:GITHUB_REPOSITORY --pattern 'nimbus-headless-windows-x64.msi' --dir $work --clobber }
  $msi = Join-Path $work 'nimbus-headless-windows-x64.msi'
  $code = Invoke-Waited -FilePath 'msiexec.exe' -Arguments @('/i', "`"$msi`"", '/qn', '/norestart', '/l*v', "`"$msiLog`"")
  Assert-That (@(0, 3010) -contains $code) "msiexec /i exited 0 or 3010 (got $code)"
  Assert-That (Test-Path -LiteralPath (Join-Path $binDir 'nimbus.exe') -PathType Leaf) "$binDir\nimbus.exe exists"
  Assert-That ((Get-UserPathCount $binDir) -ge 1) "the user PATH contains $binDir"
  Assert-That ((Get-UserChannel) -ieq 'msi') 'the user env NIMBUS_DISTRIBUTION_CHANNEL is msi'
  Assert-That (@(Get-NimbusMsiProducts -UpgradeCode $upgradeCode).Count -eq 1) 'one headless MSI is registered under the UpgradeCode'

  Write-Step '2. start the headless gateway; write a data sentinel'
  $startOut = Join-Path $work 'start.out.log'
  $startErr = Join-Path $work 'start.err.log'
  $p = Start-Process -FilePath (Join-Path $binDir 'nimbus.exe') -ArgumentList @('start', '--no-wizard') -PassThru -RedirectStandardOutput $startOut -RedirectStandardError $startErr
  $null = $p.Handle
  $exited = $p.WaitForExit(180000)
  if ($exited) {
    $p.WaitForExit()
  } else {
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    # The gateway it may already have spawned would outlive it and hold bin\ open.
    # Only a live Nimbus gateway or CLI under that pid, the helper's own check: a stale pid may
    # belong to an unrelated process.
    $stateText = $null
    try { $stateText = [IO.File]::ReadAllText($gatewayState) } catch { $stateText = $null }
    $spawned = Get-NimbusStatePid $stateText
    $spawnedProc = $null
    if ($null -ne $spawned) { $spawnedProc = Get-Process -Id $spawned -ErrorAction SilentlyContinue }
    $spawnedName = $null
    if ($spawnedProc) { $spawnedName = $(if ($spawnedProc.Path) { $spawnedProc.Path } else { $spawnedProc.ProcessName }) }
    if (Test-ShouldRunNimbusStop $stateText $spawnedName) { Stop-Process -Id $spawned -Force -ErrorAction SilentlyContinue }
  }
  Get-Content -LiteralPath $startOut, $startErr -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "    $_" }
  if (-not $exited) { Fail 'nimbus start did not exit within 180 s (stopped it and the gateway gateway.json names; its output is above)' }
  Assert-That ($p.ExitCode -eq 0) "bin\nimbus.exe start --no-wizard exited 0 (got $($p.ExitCode))"
  $deadline = (Get-Date).AddSeconds(60)
  $gatewayPid = $null
  while ($null -eq $gatewayPid -and (Get-Date) -lt $deadline) {
    if (Test-Path -LiteralPath $gatewayState -PathType Leaf) {
      # The gateway may be writing it: a sharing violation is retried, not fatal.
      try { $gatewayPid = Get-NimbusStatePid ([IO.File]::ReadAllText($gatewayState)) } catch { $gatewayPid = $null }
    }
    if ($null -eq $gatewayPid) { Start-Sleep -Milliseconds 500 }
  }
  Assert-That ($null -ne $gatewayPid) "$gatewayState names a gateway pid ($gatewayPid)"
  $gw = Get-Process -Id $gatewayPid -ErrorAction SilentlyContinue
  Assert-That ($null -ne $gw -and (Test-NimbusWatchedProcess -ExePath $gw.Path -WatchDirs @($binDir) -Names $nimbusNames)) "the gateway (pid $gatewayPid) runs from $binDir"
  $sentinelText = "windows-upgrade-smoke $([guid]::NewGuid())"
  New-Item -ItemType Directory -Force -Path $dataRoot | Out-Null
  [IO.File]::WriteAllText($sentinel, $sentinelText)

  Write-Step '3. install the desktop app silently over the running headless install'
  $code = Invoke-Setup
  Assert-That ($code -eq 0) "the desktop setup /S exited 0 (got $code)"
  Assert-That (@(Get-NimbusMsiProducts -UpgradeCode $upgradeCode).Count -eq 0) 'no headless MSI remains under the UpgradeCode'
  Assert-That (-not (Test-Path -LiteralPath (Join-Path $binDir 'nimbus.exe'))) "$binDir no longer holds nimbus.exe"
  Assert-That ((Get-UserPathCount $desktopDir) -ge 1) "the user PATH contains $desktopDir"
  Assert-That ((Get-UserPathCount $binDir) -eq 0) "the user PATH no longer contains $binDir"
  Assert-That ([string]::IsNullOrEmpty((Get-UserChannel))) 'the user env NIMBUS_DISTRIBUTION_CHANNEL is gone'
  Assert-Sentinel $sentinelText
  Assert-That (@(Get-NimbusProcesses -WatchDirs @($binDir)).Count -eq 0) "nothing runs from $binDir"
  Assert-That ($null -eq (Get-Process -Id $gatewayPid -ErrorAction SilentlyContinue)) "the headless gateway (pid $gatewayPid) has exited"
  Assert-DesktopInstalled

  Write-Step '4. reinstall the same version silently'
  $code = Invoke-Setup
  Assert-That ($code -eq 0) "the same-version setup /S exited 0 (got $code)"
  Assert-That ((Get-UserPathCount $desktopDir) -eq 1) "the user PATH holds exactly one $desktopDir entry"

  Write-Step '5. uninstall the desktop app silently'
  Invoke-DesktopUninstall $sentinelText

  Write-Step '6. install the desktop app silently over an install.ps1 layout, then uninstall'
  Install-HeadlessScriptLayout
  # As an install.ps1 install leaves it: bin\ on the user PATH (the helper's own write: raw, as
  # REG_EXPAND_SZ, then WM_SETTINGCHANGE).
  Set-UserPath -KeyPath 'HKCU:\Environment' -Edit (Add-PathEntry (Get-UserPathRaw -KeyPath 'HKCU:\Environment') $binDir)
  Assert-That ((Get-UserPathCount $binDir) -eq 1) "the user PATH contains $binDir"
  $code = Invoke-Setup
  Assert-That ($code -eq 0) "the desktop setup /S over the install.ps1 layout exited 0 (got $code)"
  $left = @($headlessFiles | Where-Object { Test-Path -LiteralPath (Join-Path $binDir $_) })
  Assert-That ($left.Count -eq 0) "$binDir no longer holds the Nimbus files (left: $($left -join ', '))"
  Assert-That ((Get-UserPathCount $binDir) -eq 0) "the user PATH no longer contains $binDir"
  Assert-That ((Get-UserPathCount $desktopDir) -eq 1) "the user PATH holds exactly one $desktopDir entry"
  Assert-Sentinel $sentinelText
  Assert-DesktopInstalled
  Invoke-DesktopUninstall $sentinelText

  Write-Step '7. a newer headless install (install.ps1 layout, reporting 99.0.0) is refused'
  Install-HeadlessScriptLayout
  $binBefore = Get-DirSnapshot $binDir
  $desktopBefore = Get-DirSnapshot $desktopDir -Exclude $binDir
  $logBefore = 0
  if (Test-Path -LiteralPath $helperLog) { $logBefore = [IO.File]::ReadAllText($helperLog).Length }
  # Step 6's uninstall removed the uninstall key, so the desktop GUI check and Tauri's own downgrade check
  # have nothing to compare: only the helper's headless check can refuse here.
  Assert-That (-not (Test-Path -LiteralPath $arpKey)) 'no desktop uninstall key before the refusal run'
  $env:NIMBUS_INSTALL_HELPER_TEST_HEADLESS_VERSION = '99.0.0'
  try { $code = Invoke-Setup } finally { Remove-Item Env:\NIMBUS_INSTALL_HELPER_TEST_HEADLESS_VERSION -ErrorAction SilentlyContinue }
  Assert-That ($code -eq 3) "the setup /S over a newer headless install exited 3, the hooks' refusal error level (got $code)"
  $logText = ''
  if (Test-Path -LiteralPath $helperLog) { $logText = [IO.File]::ReadAllText($helperLog).Substring($logBefore) }
  Assert-That ($logText.Contains('plan: Refuse:99.0.0')) 'the helper refused because of the 99.0.0 headless install'
  Assert-That ((Get-DirSnapshot $binDir) -eq $binBefore) "$binDir is unchanged"
  Assert-That ((Get-DirSnapshot $desktopDir -Exclude $binDir) -eq $desktopBefore) "nothing under $desktopDir (outside bin\) changed"
  Assert-That (-not (Test-Path -LiteralPath $arpKey)) 'no desktop uninstall key was written'

  Write-Host ''
  Write-Host 'windows-upgrade-smoke: all steps passed'
} catch {
  $failed = $true
  Write-Host "::error::$($_.Exception.Message)"
} finally {
  Write-Host ''
  Write-Host "== $helperLog"
  if (Test-Path -LiteralPath $helperLog) { Get-Content -LiteralPath $helperLog | ForEach-Object { Write-Host "  $_" } }
  if ($failed) {
    foreach ($log in $msiLog, (Join-Path $env:TEMP 'nimbus-msi-uninstall.log')) {
      if (Test-Path -LiteralPath $log) {
        Write-Host "== last 80 lines of $log"
        Get-Content -LiteralPath $log -Tail 80 | ForEach-Object { Write-Host "  $_" }
      }
    }
  }
}
if ($failed) { exit 1 }
exit 0

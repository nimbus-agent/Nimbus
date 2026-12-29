# Nimbus desktop install helper (Phase 9 slice 3b). Windows PowerShell 5.1: no PowerShell 7 syntax.
#
# The desktop NSIS installer runs this at three points (installer-hooks.nsh):
#   -Phase PreInstall    before any file is copied: refuse a desktop downgrade that is not the app's
#                        own rollback (-Rollback, checked against update-state.json; slice 4c-2b)
#                        and a downgrade of a newer headless install,
#                        stop Nimbus, uninstall the headless MSI, remove install.ps1's files, clear
#                        the stale msi channel marker and the headless bin dir's PATH entry.
#   -Phase PostInstall   after the copy: `nimbus` on the user PATH is the desktop's CLI ($InstDir).
#   -Phase PreUninstall  stop Nimbus; unless -Update, remove $InstDir from the user PATH.
# Data (%LOCALAPPDATA%\Nimbus, %APPDATA%\Nimbus) is never touched.
#
# Exit codes: 0 done; 3 refused; anything else failed. On refusal or failure stdout carries exactly
# one line, the message to show; on success stdout is empty. Everything is logged, with a
# timestamp, to %TEMP%\nimbus-desktop-install.log.
#
# Native calls (msiexec, nimbus.exe) run with $ErrorActionPreference = "Continue" scoped around
# them and are judged by $LASTEXITCODE, never by try/catch: under 5.1 a native command's stderr
# is a terminating error under "Stop", which a catch would turn into a silent pass.
param(
  [ValidateSet("PreInstall", "PostInstall", "PreUninstall")][string]$Phase,
  [string]$InstallerVersion,
  [string]$InstDir,
  [switch]$Update,
  [switch]$Rollback
)

# The pure functions (versions, the PreInstall plan, PATH edits, stop decisions) live in the lib
# beside this file. Both always ship together: the install hooks extract both, and both are bundle
# resources the uninstall hook runs from $INSTDIR only when both are there.
# A missing or unloadable lib stops here with exit 1 and one stdout line, before any action.
$NimbusLib = Join-Path $PSScriptRoot 'nimbus-install-helper-lib.ps1'
if (-not (Test-Path -LiteralPath $NimbusLib -PathType Leaf)) {
  [Console]::Out.WriteLine('Nimbus setup is incomplete: nimbus-install-helper-lib.ps1 is missing next to the helper.')
  exit 1
}
$NimbusPreviousEap = $ErrorActionPreference
$ErrorActionPreference = 'Stop'
try { . $NimbusLib } catch {
  [Console]::Out.WriteLine(("Nimbus setup is incomplete: nimbus-install-helper-lib.ps1 could not be loaded: $_" -replace '\s*\r?\n\s*', ' '))
  exit 1
}
$ErrorActionPreference = $NimbusPreviousEap

# ---------------------------------------------------------------- actions (paths are parameters)

function Write-NimbusLog {
  param([string]$Message)
  if ([string]::IsNullOrEmpty($script:NimbusLogPath)) { return }
  $line = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss.fff') + " [$PID] " + $Message + "`r`n"
  try { [System.IO.File]::AppendAllText($script:NimbusLogPath, $line, (New-Object System.Text.UTF8Encoding($false))) } catch { Write-Verbose "log write failed" }
}

# The install.ps1 (or MSI) files present in $BinDir, by name.
function Get-NimbusScriptFiles {
  param([string]$BinDir)
  if (-not (Test-Path -LiteralPath $BinDir -PathType Container)) { return @() }
  return @(Get-NimbusScriptFileNames | Where-Object { Test-Path -LiteralPath (Join-Path $BinDir $_) -PathType Leaf })
}

# Deletes only Nimbus's files from $BinDir, then the dir itself if that left it empty.
function Remove-ScriptFiles {
  param([string]$BinDir)
  if (-not (Test-Path -LiteralPath $BinDir -PathType Container)) { return }
  foreach ($n in Get-NimbusScriptFileNames) {
    $f = Join-Path $BinDir $n
    if (Test-Path -LiteralPath $f -PathType Leaf) {
      Remove-Item -LiteralPath $f -Force -ErrorAction Stop
      Write-NimbusLog "removed $f"
    }
  }
  if (@(Get-ChildItem -LiteralPath $BinDir -Force).Count -eq 0) {
    Remove-Item -LiteralPath $BinDir -Force -ErrorAction Stop
    Write-NimbusLog "removed empty $BinDir"
  }
}

function Get-NimbusWatchedProcesses {
  param([string[]]$WatchDirs, [string[]]$Names)
  return @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
      $_.Id -ne $PID -and (Test-NimbusWatchedProcess -ExePath $_.Path -WatchDirs $WatchDirs -Names $Names)
    })
}

function Wait-NimbusWatchedExit {
  param([string[]]$WatchDirs, [string[]]$Names, [int]$TimeoutSec)
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  do {
    $left = @(Get-NimbusWatchedProcesses -WatchDirs $WatchDirs -Names $Names)
    if ($left.Count -eq 0) { return @() }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  return @(Get-NimbusWatchedProcesses -WatchDirs $WatchDirs -Names $Names)
}

# The files of the install folder the installer replaces and the uninstaller deletes.
function Get-NimbusInstalledFileNames {
  return @("nimbus-desktop.exe", "nimbus.exe", "nimbus-gateway.exe", "nimbus-sandbox-helper.exe", "vec0.dll")
}

# True when $Path is missing or can be opened for writing with no sharing: no process (an exiting
# gateway, a scanner) still holds it.
function Test-NimbusFileWritable {
  param([string]$Path)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $true }
  try {
    $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
    $fs.Dispose()
    return $true
  } catch { return $false }
}

# Waits up to $TimeoutSec until every file in $Paths is writable; returns the ones still held.
# A process gone from the process list can still hold its image file for a moment (TerminateProcess
# returns before the process is torn down), and NSIS then stops on "Error opening file for writing"
# with some files already replaced.
function Wait-NimbusFilesWritable {
  param([string[]]$Paths, [int]$TimeoutSec)
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  do {
    $held = @($Paths | Where-Object { $_ -and -not (Test-NimbusFileWritable $_) })
    if ($held.Count -eq 0) { return @() }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  return @($Paths | Where-Object { $_ -and -not (Test-NimbusFileWritable $_) })
}

# gateway.json's text, or $null when $Path is empty, missing or unreadable (locked by a writer,
# or denied). Unreadable is logged and not fatal: the stop step then skips `nimbus stop` and
# still waits for, and force-stops, what runs under the watched dirs.
function Read-NimbusGatewayState {
  param([AllowNull()][string]$Path)
  if ([string]::IsNullOrEmpty($Path) -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
  try { return [System.IO.File]::ReadAllText($Path) } catch { Write-NimbusLog "gateway.json unreadable: $_"; return $null }
}

# Ends the desktop app (it would restart its gateway), asks the gateway gateway.json names to stop
# through the first CLI that exists (only when that PID is a live Nimbus process), waits, then
# force-stops what is left under the watched dirs. Throws if anything there is still running, and
# before any wait or force-stop when Nimbus refuses (exit code 3: an approved infrastructure change
# runs, and ending it would leave that change half done).
# Then waits until $FilesDir's Nimbus files can be written; one still held after $FileWaitSec is
# logged, and NSIS's own "Error opening file for writing" prompt offers Retry.
function Stop-NimbusProcesses {
  param([string[]]$WatchDirs, [string[]]$CliCandidates, [string]$GatewayStatePath, [string]$FilesDir, [int]$GraceSec = 20, [int]$ForceSec = 10, [int]$FileWaitSec = 30)
  $names = @("nimbus-desktop", "nimbus", "nimbus-gateway", "nimbus-sandbox-helper")
  foreach ($p in @(Get-NimbusWatchedProcesses -WatchDirs $WatchDirs -Names @("nimbus-desktop"))) {
    Write-NimbusLog "ending nimbus-desktop pid $($p.Id) ($($p.Path))"
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
  }
  Wait-NimbusWatchedExit -WatchDirs $WatchDirs -Names @("nimbus-desktop") -TimeoutSec 10 | Out-Null

  $stateJson = Read-NimbusGatewayState -Path $GatewayStatePath
  $statePid = Get-NimbusStatePid $stateJson
  $procName = $null
  if ($null -ne $statePid) {
    $proc = Get-Process -Id $statePid -ErrorAction SilentlyContinue
    if ($proc) { $procName = $(if ($proc.Path) { $proc.Path } else { $proc.ProcessName }) }
  }
  $cli = @($CliCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) }) | Select-Object -First 1
  if (-not (Test-ShouldRunNimbusStop $stateJson $procName)) {
    Write-NimbusLog "skipping 'nimbus stop': gateway.json pid '$statePid' is not a live Nimbus process ('$procName')"
  } elseif (-not $cli) {
    Write-NimbusLog "no Nimbus CLI found to run 'nimbus stop'"
  } else {
    # A CLI that does not even start leaves $LASTEXITCODE as it was.
    $global:LASTEXITCODE = 0
    $previous = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $out = & $cli stop 2>&1
    $code = $global:LASTEXITCODE
    $ErrorActionPreference = $previous
    $said = @(@($out) | ForEach-Object { [string]$_ })
    Write-NimbusLog "$cli stop (pid $statePid) exited $code`: $($said -join ' | ')"
    if ($code -eq 3) { throw (Get-NimbusStopRefusalText $said) }
  }

  $left = @(Wait-NimbusWatchedExit -WatchDirs $WatchDirs -Names $names -TimeoutSec $GraceSec)
  if ($left.Count -gt 0) {
    foreach ($p in $left) {
      Write-NimbusLog "force-stopping $($p.ProcessName) pid $($p.Id) ($($p.Path)) after $GraceSec s"
      Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    }
    $left = @(Wait-NimbusWatchedExit -WatchDirs $WatchDirs -Names $names -TimeoutSec $ForceSec)
  }
  Assert-NoNimbusSurvivors -Survivors $left

  if ($FilesDir) {
    $started = Get-Date
    $held = @(Wait-NimbusFilesWritable -Paths @(Get-NimbusInstalledFileNames | ForEach-Object { Join-Path $FilesDir $_ }) -TimeoutSec $FileWaitSec)
    $waited = [int]((Get-Date) - $started).TotalMilliseconds
    if ($held.Count -gt 0) {
      Write-NimbusLog "still held open after $FileWaitSec s: $($held -join ', ')"
    } elseif ($waited -ge 500) {
      Write-NimbusLog "the install folder's files were writable after $waited ms"
    }
  }
}

# The installed desktop app's version, as Tauri's installer recorded it (the key NimbusGuiInit
# reads), or $null.
function Get-NimbusDesktopVersion {
  $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Nimbus'
  try { return [string](Get-ItemProperty -LiteralPath $key -Name DisplayVersion -ErrorAction Stop).DisplayVersion } catch { return $null }
}

# Every headless MSI product registered under the UpgradeCode, through late-bound COM (5.1 has
# no interop assembly): @{ ProductCode; Version } each, Version as semver or $null.
function Get-NimbusMsiProducts {
  param([string]$UpgradeCode)
  $installer = New-Object -ComObject WindowsInstaller.Installer
  $it = $installer.GetType()
  $related = $it.InvokeMember('RelatedProducts', 'GetProperty', $null, $installer, @($UpgradeCode))
  $rt = $related.GetType()
  $count = [int]$rt.InvokeMember('Count', 'GetProperty', $null, $related, $null)
  $products = @()
  for ($n = 0; $n -lt $count; $n++) {
    $code = [string]$rt.InvokeMember('Item', 'GetProperty', $null, $related, @($n))
    $raw = [string]$it.InvokeMember('ProductInfo', 'GetProperty', $null, $installer, @($code, 'VersionString'))
    $version = ConvertTo-NimbusMsiVersion $raw
    Write-NimbusLog "headless MSI found: $code version '$raw' (semver '$version')"
    if ($null -eq $version) { Write-NimbusLog "WARNING: MSI $code has a VersionString '$raw' that is not semver; its version is unknown and cannot block a downgrade" }
    $products += @{ ProductCode = $code; Version = $version }
  }
  return $products
}

# MSIRESTARTMANAGERCONTROL=Disable: a silent removal otherwise lets Restart Manager close every
# program that holds one of the MSI's files open, not only Nimbus (which StopNimbus already ended).
# On GitHub's Windows runners that was the runner's own agent, seen reading the files for more than
# a second after the gateway exits, and the machine dropped offline.
function Invoke-MsiUninstall {
  param([string]$ProductCode, [string]$MsiLogPath)
  Write-NimbusLog "msiexec /x $ProductCode (log: $MsiLogPath)"
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  & msiexec.exe /x $ProductCode /qn /norestart MSIRESTARTMANAGERCONTROL=Disable /l*v $MsiLogPath | Out-Null
  $code = $LASTEXITCODE
  $ErrorActionPreference = $previous
  Write-NimbusLog "msiexec exited $code"
  if (-not (Test-MsiExitAccepted $code)) {
    throw "Removing the headless Nimbus MSI failed (msiexec exit $code; see $MsiLogPath)."
  }
}

# install.ps1's version: the last stdout line of `<cli> --version`, if it is semver.
function Get-NimbusCliVersion {
  param([string]$Cli)
  $previousQuiet = $env:NIMBUS_QUIET
  $env:NIMBUS_QUIET = '1'
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  $out = & $cli --version 2>$null
  $code = $LASTEXITCODE
  $ErrorActionPreference = $previous
  $env:NIMBUS_QUIET = $previousQuiet
  $text = (@($out) | ForEach-Object { [string]$_ }) -join "`n"
  $version = ConvertTo-NimbusVersion $text
  Write-NimbusLog "$Cli --version exited $code, output '$text', parsed '$version'"
  if ($code -ne 0) { return $null }
  return $version
}

function Send-NimbusEnvironmentChange {
  # Add-Type is blocked under Constrained Language Mode; the registry value is already written.
  try {
    $signature = @'
[DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Auto)]
public static extern IntPtr SendMessageTimeout(
  IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam,
  uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
'@
    $type = Add-Type -MemberDefinition $signature -Name 'NimbusDesktopEnvBroadcast' -Namespace Win32 -PassThru
    [UIntPtr]$result = [UIntPtr]::Zero
    $type::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, "Environment", 0x0002, 5000, [ref]$result) | Out-Null
    Write-NimbusLog "broadcast WM_SETTINGCHANGE Environment"
  } catch {
    Write-NimbusLog "could not broadcast WM_SETTINGCHANGE: $_"
  }
}

# The user PATH exactly as stored (%VAR% entries unexpanded), from $KeyPath (HKCU:\Environment).
function Get-UserPathRaw {
  param([string]$KeyPath)
  if (-not (Test-Path -LiteralPath $KeyPath)) { return '' }
  return [string](Get-Item -LiteralPath $KeyPath).GetValue('Path', $null, 'DoNotExpandEnvironmentNames')
}

# Applies a Remove/Add-PathEntry result: writes REG_EXPAND_SZ and broadcasts, only on a change.
function Set-UserPath {
  param([string]$KeyPath, [object]$Edit)
  if (-not $Edit.Changed) { Write-NimbusLog "user PATH unchanged"; return }
  Set-ItemProperty -LiteralPath $KeyPath -Name Path -Value $Edit.Path -Type ExpandString
  Write-NimbusLog "user PATH set to: $($Edit.Path)"
  Send-NimbusEnvironmentChange
}

function Clear-StaleMsiChannel {
  $value = [Environment]::GetEnvironmentVariable("NIMBUS_DISTRIBUTION_CHANNEL", "User")
  if ($null -ne $value -and $value -ieq 'msi') {
    [Environment]::SetEnvironmentVariable("NIMBUS_DISTRIBUTION_CHANNEL", $null, "User")
    Write-NimbusLog "cleared stale NIMBUS_DISTRIBUTION_CHANNEL=msi"
    Send-NimbusEnvironmentChange
  }
}

# ---------------------------------------------------------------- phases

function Invoke-NimbusPreInstall {
  param([string]$InstallerVersion, [string]$InstDir, [hashtable]$Paths, [bool]$Rollback)
  if (-not (Test-NimbusSemver $InstallerVersion)) { throw "InstallerVersion '$InstallerVersion' is not semver." }
  # The desktop app's own downgrade check (slice 4c-2b), in every mode: Tauri's is off.
  $desktop = Get-NimbusDesktopVersion
  $stateText = $null
  if ($Rollback -and (Test-Path -LiteralPath $Paths.UpdateState -PathType Leaf)) {
    try { $stateText = [System.IO.File]::ReadAllText($Paths.UpdateState) } catch { Write-NimbusLog "update-state.json unreadable: $_" }
  }
  $refusal = Get-NimbusDesktopDowngradeRefusal -Installed $desktop -InstallerVersion $InstallerVersion -Rollback $Rollback -StateJson $stateText
  Write-NimbusLog "desktop installed=$desktop rollback=$Rollback refused=$($null -ne $refusal)"
  if ($null -ne $refusal) {
    $script:NimbusMessage = $refusal
    return 3
  }
  $binDir = $Paths.BinDir
  $msis = @(Get-NimbusMsiProducts -UpgradeCode '{7E9F3C2A-1B4D-4E6F-9A8C-2D5E1F0B3C7A}')
  $msiVersion = $null
  foreach ($m in $msis) {
    if ($m.Version -and ($null -eq $msiVersion -or (Compare-NimbusVersion $m.Version $msiVersion) -gt 0)) { $msiVersion = $m.Version }
  }
  $files = @(Get-NimbusScriptFiles -BinDir $binDir)
  $scriptVersion = $null
  $binCli = Join-Path $binDir "nimbus.exe"
  if (Test-Path -LiteralPath $binCli -PathType Leaf) {
    $scriptVersion = Get-NimbusCliVersion -Cli $binCli
    if ($null -eq $scriptVersion) { Write-NimbusLog "headless version unknown; proceeding as if older" }
  }
  $override = Get-NimbusTestVersionOverride $env:GITHUB_ACTIONS $env:NIMBUS_INSTALL_HELPER_TEST_HEADLESS_VERSION $scriptVersion
  if ($null -ne $override -and $files.Count -gt 0) {
    Write-NimbusLog "TEST: headless version overridden to $override"
    $scriptVersion = $override
  }
  $state = @{
    MsiProductCode   = $(if ($msis.Count -gt 0) { $msis[0].ProductCode } else { $null })
    MsiVersion       = $msiVersion
    ScriptBinFiles   = $files
    ScriptVersion    = $scriptVersion
    InstallerVersion = $InstallerVersion
  }
  $plan = @(Get-NimbusPreInstallPlan -State $state)
  Write-NimbusLog "plan: $($plan -join ', ')"
  if ($plan[0] -like 'Refuse:*') {
    $installed = $plan[0].Substring('Refuse:'.Length)
    $script:NimbusMessage = "A newer Nimbus ($installed) is installed. This installer is $InstallerVersion; install Nimbus $installed or newer instead."
    return 3
  }
  foreach ($step in $plan) {
    Write-NimbusLog "step: $step"
    switch ($step) {
      "StopNimbus" { Stop-NimbusProcesses -WatchDirs @($InstDir, $binDir) -CliCandidates @((Join-Path $InstDir "nimbus.exe"), $binCli) -GatewayStatePath $Paths.GatewayState -FilesDir $InstDir }
      "UninstallMsi" { foreach ($m in $msis) { Invoke-MsiUninstall -ProductCode $m.ProductCode -MsiLogPath $Paths.MsiLog } }
      "RemoveScriptFiles" { Remove-ScriptFiles -BinDir $binDir }
      "ClearStaleChannel" { Clear-StaleMsiChannel }
      "RemoveBinPathEntry" { Set-UserPath -KeyPath $Paths.EnvKey -Edit (Remove-PathEntry (Get-UserPathRaw -KeyPath $Paths.EnvKey) $binDir) }
      default { throw "unknown plan step '$step'" }
    }
  }
  return 0
}

function Invoke-NimbusInstallHelper {
  param([string]$Phase, [string]$InstallerVersion, [string]$InstDir, [bool]$IsUpdate, [bool]$IsRollback)
  $ErrorActionPreference = "Stop"
  $script:NimbusLogPath = Join-Path $env:TEMP "nimbus-desktop-install.log"
  $script:NimbusMessage = $null
  $code = 1
  try {
    Write-NimbusLog "== $Phase installer=$InstallerVersion instdir=$InstDir update=$IsUpdate"
    if ([string]::IsNullOrEmpty($Phase)) { throw "-Phase is required." }
    if ([string]::IsNullOrEmpty($InstDir)) { throw "-InstDir is required." }
    $InstDir = ConvertTo-NimbusInstDir $InstDir
    $paths = @{
      BinDir       = Join-Path $env:LOCALAPPDATA "Programs\Nimbus\bin"
      # The CLI's Windows dataDir (packages/cli/src/paths.ts) + gateway.json (lib/gateway-process.ts).
      GatewayState = Join-Path $env:LOCALAPPDATA "Nimbus\data\gateway.json"
      # The app's update record (ui/src-tauri desktop_update.rs STATE_FILE), beside gateway.json.
      UpdateState  = Join-Path $env:LOCALAPPDATA "Nimbus\data\update-state.json"
      MsiLog       = Join-Path $env:TEMP "nimbus-msi-uninstall.log"
      EnvKey       = 'HKCU:\Environment'
    }
    switch ($Phase) {
      "PreInstall" { $code = Invoke-NimbusPreInstall -InstallerVersion $InstallerVersion -InstDir $InstDir -Paths $paths -Rollback $IsRollback }
      "PostInstall" {
        $removed = Remove-PathEntry (Get-UserPathRaw -KeyPath $paths.EnvKey) $paths.BinDir
        $added = Add-PathEntry $removed.Path $InstDir
        Set-UserPath -KeyPath $paths.EnvKey -Edit ([pscustomobject]@{ Path = $added.Path; Changed = ($removed.Changed -or $added.Changed) })
        $code = 0
      }
      "PreUninstall" {
        Stop-NimbusProcesses -WatchDirs @($InstDir, $paths.BinDir) -CliCandidates @((Join-Path $InstDir "nimbus.exe"), (Join-Path $paths.BinDir "nimbus.exe")) -GatewayStatePath $paths.GatewayState -FilesDir $InstDir
        if (-not $IsUpdate) { Set-UserPath -KeyPath $paths.EnvKey -Edit (Remove-PathEntry (Get-UserPathRaw -KeyPath $paths.EnvKey) $InstDir) }
        $code = 0
      }
    }
  } catch {
    Write-NimbusLog "FAILED: $_"
    $script:NimbusMessage = ("Nimbus setup could not finish: $_" -replace '\s*\r?\n\s*', ' ')
    $code = 1
  }
  Write-NimbusLog "== $Phase exit $code"
  return $code
}

if ($MyInvocation.InvocationName -ne '.') {
  # Every pipeline output is collected here, so stdout carries only the message line.
  $results = @(Invoke-NimbusInstallHelper -Phase $Phase -InstallerVersion $InstallerVersion -InstDir $InstDir -IsUpdate $Update.IsPresent -IsRollback $Rollback.IsPresent)
  $exitCode = [int]$results[$results.Count - 1]
  if ($script:NimbusMessage) { [Console]::Out.WriteLine($script:NimbusMessage) }
  exit $exitCode
}

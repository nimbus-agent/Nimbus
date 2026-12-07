# Nimbus desktop install helper (Phase 9 slice 3b). Windows PowerShell 5.1: no PowerShell 7 syntax.
#
# The desktop NSIS installer runs this at three points (installer-hooks.nsh):
#   -Phase PreInstall    before any file is copied: refuse a downgrade of a newer headless install,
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
  [switch]$Update
)

# ---------------------------------------------------------------- pure functions

function Test-NimbusSemver {
  param([AllowNull()][string]$Text)
  if ([string]::IsNullOrEmpty($Text)) { return $false }
  return ($Text -match '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$')
}

# -1, 0 or 1 by semver precedence (build metadata ignored). Throws on a non-semver string.
function Compare-NimbusVersion {
  param([string]$a, [string]$b)
  $re = '^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$'
  $ma = [regex]::Match([string]$a, $re)
  $mb = [regex]::Match([string]$b, $re)
  if (-not $ma.Success) { throw "Not a semver version: '$a'" }
  if (-not $mb.Success) { throw "Not a semver version: '$b'" }
  foreach ($g in 1, 2, 3) {
    $x = [decimal]$ma.Groups[$g].Value
    $y = [decimal]$mb.Groups[$g].Value
    if ($x -lt $y) { return -1 }
    if ($x -gt $y) { return 1 }
  }
  $pa = $ma.Groups[4].Value
  $pb = $mb.Groups[4].Value
  if ($pa -eq '' -and $pb -eq '') { return 0 }
  if ($pa -eq '') { return 1 }
  if ($pb -eq '') { return -1 }
  $ia = $pa.Split('.')
  $ib = $pb.Split('.')
  $n = [Math]::Min($ia.Length, $ib.Length)
  for ($k = 0; $k -lt $n; $k++) {
    $na = $ia[$k] -match '^\d+$'
    $nb = $ib[$k] -match '^\d+$'
    if ($na -and $nb) {
      $x = [decimal]$ia[$k]
      $y = [decimal]$ib[$k]
      if ($x -lt $y) { return -1 }
      if ($x -gt $y) { return 1 }
    } elseif ($na) {
      return -1
    } elseif ($nb) {
      return 1
    } else {
      $c = [string]::CompareOrdinal($ia[$k], $ib[$k])
      if ($c -lt 0) { return -1 }
      if ($c -gt 0) { return 1 }
    }
  }
  if ($ia.Length -lt $ib.Length) { return -1 }
  if ($ia.Length -gt $ib.Length) { return 1 }
  return 0
}

# The last non-empty line of `nimbus --version` output, if it is semver; else $null.
function ConvertTo-NimbusVersion {
  param([AllowNull()][string]$Text)
  if ([string]::IsNullOrEmpty($Text)) { return $null }
  $lines = @($Text -split '\r?\n' | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
  if ($lines.Count -eq 0) { return $null }
  $last = $lines[$lines.Count - 1]
  if (Test-NimbusSemver $last) { return $last }
  return $null
}

# PATH entries are equal case-insensitively, ignoring a trailing backslash.
function Add-PathEntry {
  param([AllowNull()][string]$path, [string]$entry)
  $segments = @([string]$path -split ';' | Where-Object { $_.Trim() -ne '' })
  $key = $entry.Trim().TrimEnd('\')
  $present = @($segments | Where-Object { $_.Trim().TrimEnd('\') -ieq $key })
  if ($key -ne '' -and $present.Count -eq 0) { $segments += $entry }
  return ($segments -join ';')
}

function Remove-PathEntry {
  param([AllowNull()][string]$path, [string]$entry)
  $key = $entry.Trim().TrimEnd('\')
  $segments = @([string]$path -split ';' | Where-Object {
      $_.Trim() -ne '' -and $_.Trim().TrimEnd('\') -ine $key
    })
  return ($segments -join ';')
}

# CI-only: Task 4's downgrade step stands a fake newer version in for install.ps1's.
function Get-NimbusTestVersionOverride {
  param([AllowNull()][string]$githubActions, [AllowNull()][string]$value)
  if ($githubActions -ne 'true') { return $null }
  if (-not (Test-NimbusSemver $value)) { return $null }
  return $value
}

# The PreInstall steps, in order, for the detected state. A non-semver headless version counts as
# unknown (older). Refuses when any known headless version is newer than the installer.
function Get-NimbusPreInstallPlan {
  param([hashtable]$State)
  $newest = $null
  foreach ($v in @($State.MsiVersion, $State.ScriptVersion)) {
    if (Test-NimbusSemver $v) {
      if ($null -eq $newest -or (Compare-NimbusVersion $v $newest) -gt 0) { $newest = $v }
    }
  }
  if ($null -ne $newest -and (Compare-NimbusVersion $newest $State.InstallerVersion) -gt 0) {
    return [string[]]@("Refuse:$newest")
  }
  $steps = @("StopNimbus")
  if (-not [string]::IsNullOrEmpty($State.MsiProductCode)) { $steps += "UninstallMsi" }
  if (@($State.ScriptBinFiles | Where-Object { $_ }).Count -gt 0) { $steps += "RemoveScriptFiles" }
  $steps += "ClearStaleChannel"
  $steps += "RemoveBinPathEntry"
  return [string[]]$steps
}

function Get-NimbusScriptFileNames {
  $names = @("nimbus.exe", "nimbus-gateway.exe", "nimbus-sandbox-helper.exe", "vec0.dll")
  $all = @()
  foreach ($n in $names) { $all += $n; $all += "$n.old"; $all += "$n.new" }
  return $all
}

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

# Processes running a Nimbus binary from under one of $WatchDirs. Only Nimbus's own executables
# count: a folder the user picked may hold other programs, and those are never stopped.
function Get-NimbusWatchedProcesses {
  param([string[]]$WatchDirs, [string[]]$Names)
  $prefixes = @($WatchDirs | Where-Object { $_ } | ForEach-Object { $_.TrimEnd('\', '/') + '\' })
  return @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
      $p = $_
      $p.Id -ne $PID -and $p.Path -and ($Names -contains $p.ProcessName) -and
      @($prefixes | Where-Object { $p.Path.StartsWith($_, [System.StringComparison]::OrdinalIgnoreCase) }).Count -gt 0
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

# Ends the desktop app (it would restart its gateway), asks the gateway to stop through the first
# CLI that exists, waits, then force-stops what is left under the watched dirs. Throws if anything
# there is still running: files are never copied over a running gateway.
function Stop-NimbusProcesses {
  param([string[]]$WatchDirs, [string[]]$CliCandidates, [int]$GraceSec = 20, [int]$ForceSec = 10)
  $names = @("nimbus-desktop", "nimbus", "nimbus-gateway", "nimbus-sandbox-helper")
  foreach ($p in @(Get-NimbusWatchedProcesses -WatchDirs $WatchDirs -Names @("nimbus-desktop"))) {
    Write-NimbusLog "ending nimbus-desktop pid $($p.Id) ($($p.Path))"
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
  }
  Wait-NimbusWatchedExit -WatchDirs $WatchDirs -Names @("nimbus-desktop") -TimeoutSec 10 | Out-Null

  $cli = @($CliCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) }) | Select-Object -First 1
  if ($cli) {
    $previous = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $out = & $cli stop 2>&1
    $code = $LASTEXITCODE
    $ErrorActionPreference = $previous
    Write-NimbusLog "$cli stop exited $code`: $((@($out) | ForEach-Object { [string]$_ }) -join ' | ')"
  } else {
    Write-NimbusLog "no Nimbus CLI found to run 'nimbus stop'"
  }

  $left = @(Wait-NimbusWatchedExit -WatchDirs $WatchDirs -Names $names -TimeoutSec $GraceSec)
  if ($left.Count -gt 0) {
    foreach ($p in $left) {
      Write-NimbusLog "force-stopping $($p.ProcessName) pid $($p.Id) ($($p.Path)) after $GraceSec s"
      Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    }
    $left = @(Wait-NimbusWatchedExit -WatchDirs $WatchDirs -Names $names -TimeoutSec $ForceSec)
  }
  if ($left.Count -gt 0) {
    $what = ($left | ForEach-Object { "$($_.ProcessName) pid $($_.Id)" }) -join ', '
    throw "Nimbus is still running ($what) and could not be stopped. Run 'nimbus stop' (or end those processes), then run this installer again."
  }
}

# The headless MSI by UpgradeCode, through late-bound COM (5.1 has no interop assembly).
# Returns @{ ProductCode; Version } of the newest related product, or $null.
function Get-NimbusMsiProduct {
  param([string]$UpgradeCode)
  $installer = New-Object -ComObject WindowsInstaller.Installer
  $it = $installer.GetType()
  $related = $it.InvokeMember('RelatedProducts', 'GetProperty', $null, $installer, @($UpgradeCode))
  $rt = $related.GetType()
  $count = [int]$rt.InvokeMember('Count', 'GetProperty', $null, $related, $null)
  $best = $null
  for ($n = 0; $n -lt $count; $n++) {
    $code = [string]$rt.InvokeMember('Item', 'GetProperty', $null, $related, @($n))
    $version = [string]$it.InvokeMember('ProductInfo', 'GetProperty', $null, $installer, @($code, 'VersionString'))
    Write-NimbusLog "headless MSI found: $code version $version"
    if ($null -eq $best) {
      $best = @{ ProductCode = $code; Version = $version }
    } elseif ((Test-NimbusSemver $version) -and (-not (Test-NimbusSemver $best.Version) -or (Compare-NimbusVersion $version $best.Version) -gt 0)) {
      $best = @{ ProductCode = $code; Version = $version }
    }
  }
  if ($count -gt 1) { Write-NimbusLog "more than one headless MSI is registered; removing $($best.ProductCode)" }
  return $best
}

function Invoke-MsiUninstall {
  param([string]$ProductCode, [string]$MsiLogPath)
  Write-NimbusLog "msiexec /x $ProductCode (log: $MsiLogPath)"
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  & msiexec.exe /x $ProductCode /qn /norestart /l*v $MsiLogPath | Out-Null
  $code = $LASTEXITCODE
  $ErrorActionPreference = $previous
  Write-NimbusLog "msiexec exited $code"
  if (@(0, 1605, 3010) -notcontains $code) {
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

# Writes the user PATH (only when it changed) and broadcasts the change.
function Set-UserPath {
  param([AllowNull()][string]$Current, [string]$Value)
  if ([string]$Current -ceq $Value) { Write-NimbusLog "user PATH unchanged"; return }
  [Environment]::SetEnvironmentVariable("Path", $Value, "User")
  Write-NimbusLog "user PATH set to: $Value"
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
  param([string]$InstallerVersion, [string]$InstDir, [string]$BinDir)
  if (-not (Test-NimbusSemver $InstallerVersion)) { throw "InstallerVersion '$InstallerVersion' is not semver." }
  $msi = Get-NimbusMsiProduct -UpgradeCode '{7E9F3C2A-1B4D-4E6F-9A8C-2D5E1F0B3C7A}'
  $files = @(Get-NimbusScriptFiles -BinDir $BinDir)
  $scriptVersion = $null
  $binCli = Join-Path $BinDir "nimbus.exe"
  if (Test-Path -LiteralPath $binCli -PathType Leaf) {
    $scriptVersion = Get-NimbusCliVersion -Cli $binCli
    if ($null -eq $scriptVersion) { Write-NimbusLog "headless version unknown; proceeding as if older" }
  }
  $override = Get-NimbusTestVersionOverride $env:GITHUB_ACTIONS $env:NIMBUS_INSTALL_HELPER_TEST_HEADLESS_VERSION
  if ($null -ne $override -and $files.Count -gt 0) {
    Write-NimbusLog "TEST: headless version overridden to $override"
    $scriptVersion = $override
  }
  $state = @{
    MsiProductCode   = $(if ($msi) { $msi.ProductCode } else { $null })
    MsiVersion       = $(if ($msi) { $msi.Version } else { $null })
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
      "StopNimbus" { Stop-NimbusProcesses -WatchDirs @($InstDir, $BinDir) -CliCandidates @((Join-Path $InstDir "nimbus.exe"), $binCli) }
      "UninstallMsi" { Invoke-MsiUninstall -ProductCode $state.MsiProductCode -MsiLogPath (Join-Path $env:TEMP "nimbus-msi-uninstall.log") }
      "RemoveScriptFiles" { Remove-ScriptFiles -BinDir $BinDir }
      "ClearStaleChannel" { Clear-StaleMsiChannel }
      "RemoveBinPathEntry" {
        $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
        Set-UserPath -Current $userPath -Value (Remove-PathEntry $userPath $BinDir)
      }
      default { throw "unknown plan step '$step'" }
    }
  }
  return 0
}

function Invoke-NimbusInstallHelper {
  param([string]$Phase, [string]$InstallerVersion, [string]$InstDir, [bool]$IsUpdate)
  $ErrorActionPreference = "Stop"
  $script:NimbusLogPath = Join-Path $env:TEMP "nimbus-desktop-install.log"
  $script:NimbusMessage = $null
  $code = 1
  try {
    Write-NimbusLog "== $Phase installer=$InstallerVersion instdir=$InstDir update=$IsUpdate"
    if ([string]::IsNullOrEmpty($Phase)) { throw "-Phase is required." }
    if ([string]::IsNullOrEmpty($InstDir)) { throw "-InstDir is required." }
    $InstDir = $InstDir.TrimEnd('\')
    $binDir = Join-Path $env:LOCALAPPDATA "Programs\Nimbus\bin"
    $cliCandidates = @((Join-Path $InstDir "nimbus.exe"), (Join-Path $binDir "nimbus.exe"))
    switch ($Phase) {
      "PreInstall" { $code = Invoke-NimbusPreInstall -InstallerVersion $InstallerVersion -InstDir $InstDir -BinDir $binDir }
      "PostInstall" {
        $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
        Set-UserPath -Current $userPath -Value (Add-PathEntry (Remove-PathEntry $userPath $binDir) $InstDir)
        $code = 0
      }
      "PreUninstall" {
        Stop-NimbusProcesses -WatchDirs @($InstDir, $binDir) -CliCandidates $cliCandidates
        if (-not $IsUpdate) {
          $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
          Set-UserPath -Current $userPath -Value (Remove-PathEntry $userPath $InstDir)
        }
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
  $results = @(Invoke-NimbusInstallHelper -Phase $Phase -InstallerVersion $InstallerVersion -InstDir $InstDir -IsUpdate $Update.IsPresent)
  $exitCode = [int]$results[$results.Count - 1]
  if ($script:NimbusMessage) { [Console]::Out.WriteLine($script:NimbusMessage) }
  exit $exitCode
}

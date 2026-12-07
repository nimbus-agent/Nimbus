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
    if ($x -ne $y) { return [Math]::Sign($x - $y) }
  }
  $pa = $ma.Groups[4].Value
  $pb = $mb.Groups[4].Value
  if ($pa -eq '' -and $pb -eq '') { return 0 }
  if ($pa -eq '') { return 1 }
  if ($pb -eq '') { return -1 }
  $ia = $pa.Split('.')
  $ib = $pb.Split('.')
  for ($k = 0; $k -lt [Math]::Min($ia.Length, $ib.Length); $k++) {
    $na = $ia[$k] -match '^\d+$'
    $nb = $ib[$k] -match '^\d+$'
    if ($na -and $nb) { $c = [Math]::Sign([decimal]$ia[$k] - [decimal]$ib[$k]) }
    elseif ($na) { $c = -1 }
    elseif ($nb) { $c = 1 }
    else { $c = [Math]::Sign([string]::CompareOrdinal($ia[$k], $ib[$k])) }
    if ($c -ne 0) { return $c }
  }
  return [Math]::Sign($ia.Length - $ib.Length)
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

# An MSI VersionString as semver: a 4-part numeric x.y.z.w keeps x.y.z; anything else is $null.
function ConvertTo-NimbusMsiVersion {
  param([AllowNull()][string]$Text)
  if (Test-NimbusSemver $Text) { return $Text }
  if ([string]$Text -match '^(\d+\.\d+\.\d+)\.\d+$') { return $Matches[1] }
  return $null
}
function ConvertTo-NimbusInstDir { param([string]$Dir); $d = $Dir.TrimEnd('\'); if ($d -match '^[A-Za-z]:(\\\.)?$') { return $d.Substring(0, 2) + '\' }; return $d } # NSIS passes a drive root as X:\.

# PATH segments are equal case-insensitively, ignoring a trailing backslash, raw or expanded. Both
# edits keep every other segment byte-for-byte (empty ones included) and report whether they
# changed anything, so the caller writes only a real change.
function Test-PathSegmentEqual {
  param([string]$segment, [string]$entry)
  $key = $entry.Trim().TrimEnd('\')
  if ($key -eq '' -or $segment.Trim() -eq '') { return $false }
  if ($segment.Trim().TrimEnd('\') -ieq $key) { return $true }
  return ([Environment]::ExpandEnvironmentVariables($segment).Trim().TrimEnd('\') -ieq $key)
}

function Add-PathEntry {
  param([AllowNull()][string]$path, [string]$entry)
  $path = [string]$path
  $present = @($path -split ';' | Where-Object { Test-PathSegmentEqual $_ $entry })
  if ($entry.Trim() -eq '' -or $present.Count -gt 0) { return [pscustomobject]@{ Path = $path; Changed = $false } }
  if ($path -eq '' -or $path.EndsWith(';')) { $new = $path + $entry } else { $new = $path + ';' + $entry }
  return [pscustomobject]@{ Path = $new; Changed = $true }
}

function Remove-PathEntry {
  param([AllowNull()][string]$path, [string]$entry)
  $path = [string]$path
  $all = $path -split ';'
  $kept = @($all | Where-Object { -not (Test-PathSegmentEqual $_ $entry) })
  if ($kept.Count -eq $all.Count) { return [pscustomobject]@{ Path = $path; Changed = $false } }
  return [pscustomobject]@{ Path = ($kept -join ';'); Changed = $true }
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
  $all = @()
  foreach ($n in "nimbus.exe", "nimbus-gateway.exe", "nimbus-sandbox-helper.exe", "vec0.dll") { $all += $n, "$n.old", "$n.new" }
  return $all
}

# The Nimbus base name of an executable path or process name: leaf, minus a trailing .old/.new
# left by install.ps1's staged replace, minus .exe, lower-cased ("nimbus-gateway.exe.old" ->
# "nimbus-gateway").
function ConvertTo-NimbusExeBase {
  param([AllowNull()][string]$NameOrPath)
  $leaf = ([string]$NameOrPath -split '[\\/]')[-1]
  return ($leaf -replace '\.(old|new)$', '' -replace '\.exe$', '').ToLowerInvariant()
}

# True when $ExePath is a Nimbus executable ($Names, base names) under one of $WatchDirs. A folder
# the user picked may hold other programs; only Nimbus's own executables ever match.
function Test-NimbusWatchedProcess {
  param([AllowNull()][string]$ExePath, [string[]]$WatchDirs, [string[]]$Names)
  if ([string]::IsNullOrEmpty($ExePath)) { return $false }
  if ($Names -notcontains (ConvertTo-NimbusExeBase $ExePath)) { return $false }
  foreach ($d in @($WatchDirs | Where-Object { $_ })) {
    if ($ExePath.StartsWith($d.TrimEnd('\', '/') + '\', [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
  }
  return $false
}

# The PID gateway.json names, or $null when the text is missing, not JSON or has no positive
# integral pid.
function Get-NimbusStatePid {
  param([AllowNull()][string]$stateJson)
  if ([string]::IsNullOrEmpty($stateJson)) { return $null }
  try { $o = ConvertFrom-Json -InputObject $stateJson } catch { return $null }
  if ($null -eq $o -or $o -isnot [System.Management.Automation.PSCustomObject]) { return $null }
  $p = $o.pid
  if ($null -eq $p -or $p -isnot [ValueType] -or $p -is [bool]) { return $null }
  if ([double]$p -le 0 -or [double]$p -ne [Math]::Floor([double]$p)) { return $null }
  return [int]$p
}

# `nimbus stop` terminates whatever PID gateway.json names, unchecked. Run it only when that PID
# is alive ($processName is its name or path, $null when no such process) and is a Nimbus gateway
# or CLI; after a crash or reboot the PID may belong to an unrelated process.
function Test-ShouldRunNimbusStop {
  param([AllowNull()][string]$stateJson, [AllowNull()][string]$processName)
  if ($null -eq (Get-NimbusStatePid $stateJson)) { return $false }
  if ([string]::IsNullOrEmpty($processName)) { return $false }
  return (@("nimbus-gateway", "nimbus") -contains (ConvertTo-NimbusExeBase $processName))
}

function Test-MsiExitAccepted {
  param([int]$code)
  return (@(0, 1605, 3010) -contains $code)
}

# Throws when any watched Nimbus process survived the stop: files are never copied over one.
function Assert-NoNimbusSurvivors {
  param([object[]]$Survivors)
  $left = @($Survivors | Where-Object { $_ })
  if ($left.Count -eq 0) { return }
  $what = ($left | ForEach-Object { "$($_.ProcessName) pid $($_.Id)" }) -join ', '
  throw "Nimbus is still running ($what) and could not be stopped. Run 'nimbus stop' (or end those processes), then run this installer again."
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

# Ends the desktop app (it would restart its gateway), asks the gateway gateway.json names to stop
# through the first CLI that exists (only when that PID is a live Nimbus process), waits, then
# force-stops what is left under the watched dirs. Throws if anything there is still running.
function Stop-NimbusProcesses {
  param([string[]]$WatchDirs, [string[]]$CliCandidates, [string]$GatewayStatePath, [int]$GraceSec = 20, [int]$ForceSec = 10)
  $names = @("nimbus-desktop", "nimbus", "nimbus-gateway", "nimbus-sandbox-helper")
  foreach ($p in @(Get-NimbusWatchedProcesses -WatchDirs $WatchDirs -Names @("nimbus-desktop"))) {
    Write-NimbusLog "ending nimbus-desktop pid $($p.Id) ($($p.Path))"
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
  }
  Wait-NimbusWatchedExit -WatchDirs $WatchDirs -Names @("nimbus-desktop") -TimeoutSec 10 | Out-Null

  $stateJson = $null
  if ($GatewayStatePath -and (Test-Path -LiteralPath $GatewayStatePath -PathType Leaf)) {
    $stateJson = [System.IO.File]::ReadAllText($GatewayStatePath)
  }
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
    $previous = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $out = & $cli stop 2>&1
    $code = $LASTEXITCODE
    $ErrorActionPreference = $previous
    Write-NimbusLog "$cli stop (pid $statePid) exited $code`: $((@($out) | ForEach-Object { [string]$_ }) -join ' | ')"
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

function Invoke-MsiUninstall {
  param([string]$ProductCode, [string]$MsiLogPath)
  Write-NimbusLog "msiexec /x $ProductCode (log: $MsiLogPath)"
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  & msiexec.exe /x $ProductCode /qn /norestart /l*v $MsiLogPath | Out-Null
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
  param([string]$InstallerVersion, [string]$InstDir, [hashtable]$Paths)
  if (-not (Test-NimbusSemver $InstallerVersion)) { throw "InstallerVersion '$InstallerVersion' is not semver." }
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
  $override = Get-NimbusTestVersionOverride $env:GITHUB_ACTIONS $env:NIMBUS_INSTALL_HELPER_TEST_HEADLESS_VERSION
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
      "StopNimbus" { Stop-NimbusProcesses -WatchDirs @($InstDir, $binDir) -CliCandidates @((Join-Path $InstDir "nimbus.exe"), $binCli) -GatewayStatePath $Paths.GatewayState }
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
  param([string]$Phase, [string]$InstallerVersion, [string]$InstDir, [bool]$IsUpdate)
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
      MsiLog       = Join-Path $env:TEMP "nimbus-msi-uninstall.log"
      EnvKey       = 'HKCU:\Environment'
    }
    switch ($Phase) {
      "PreInstall" { $code = Invoke-NimbusPreInstall -InstallerVersion $InstallerVersion -InstDir $InstDir -Paths $paths }
      "PostInstall" {
        $removed = Remove-PathEntry (Get-UserPathRaw -KeyPath $paths.EnvKey) $paths.BinDir
        $added = Add-PathEntry $removed.Path $InstDir
        Set-UserPath -KeyPath $paths.EnvKey -Edit ([pscustomobject]@{ Path = $added.Path; Changed = ($removed.Changed -or $added.Changed) })
        $code = 0
      }
      "PreUninstall" {
        Stop-NimbusProcesses -WatchDirs @($InstDir, $paths.BinDir) -CliCandidates @((Join-Path $InstDir "nimbus.exe"), (Join-Path $paths.BinDir "nimbus.exe")) -GatewayStatePath $paths.GatewayState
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
  $results = @(Invoke-NimbusInstallHelper -Phase $Phase -InstallerVersion $InstallerVersion -InstDir $InstDir -IsUpdate $Update.IsPresent)
  $exitCode = [int]$results[$results.Count - 1]
  if ($script:NimbusMessage) { [Console]::Out.WriteLine($script:NimbusMessage) }
  exit $exitCode
}

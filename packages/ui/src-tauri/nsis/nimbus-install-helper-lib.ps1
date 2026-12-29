# Nimbus desktop install helper, pure functions (Phase 9 slice 3b). Windows PowerShell 5.1: no
# PowerShell 7 syntax.
#
# Dot-sourced by nimbus-install-helper.ps1, which holds the actions and the phases; the two files
# always ship together. Nothing here touches the machine: no registry, process, file or native
# call. scripts/desktop/nsis-install-helper*.test.ts run these functions directly.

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

# -InstDir as a folder path without a trailing "\". NSIS passes a drive root as X:\. (X: alone
# would be drive-relative), which becomes X:\ again.
function ConvertTo-NimbusInstDir {
  param([string]$Dir)
  $d = $Dir.TrimEnd('\')
  if ($d -match '^[A-Za-z]:(\\\.)?$') { return $d.Substring(0, 2) + '\' }
  return $d
}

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

# CI-only: the smoke's refusal step stands a fake newer version in for install.ps1's. It only ever
# raises the version: when the real one ($scriptVersion) is known and not older, it is kept.
function Get-NimbusTestVersionOverride {
  param([AllowNull()][string]$githubActions, [AllowNull()][string]$value, [AllowNull()][string]$scriptVersion)
  if ($githubActions -ne 'true') { return $null }
  if (-not (Test-NimbusSemver $value)) { return $null }
  if ((Test-NimbusSemver $scriptVersion) -and (Compare-NimbusVersion $value $scriptVersion) -le 0) { return $null }
  return $value
}

# A desktop downgrade (the installed app newer than this installer) is refused unless it is the
# app's own rollback (Phase 9 slice 4c-2b): -Rollback (the app passes /NIMBUSROLLBACK) AND
# update-state.json's rollingBack names exactly this move, from the installed version to this
# installer's. The message, or $null to go on. An unknown installed version is not a downgrade.
function Get-NimbusDesktopDowngradeRefusal {
  param([AllowNull()][string]$Installed, [string]$InstallerVersion, [bool]$Rollback, [AllowNull()][string]$StateJson)
  if (-not (Test-NimbusSemver $Installed)) { return $null }
  if ((Compare-NimbusVersion $Installed $InstallerVersion) -le 0) { return $null }
  $refuse = "A newer Nimbus ($Installed) is installed. This installer is $InstallerVersion; install Nimbus $Installed or newer instead."
  if (-not $Rollback -or [string]::IsNullOrEmpty($StateJson)) { return $refuse }
  try { $o = ConvertFrom-Json -InputObject $StateJson } catch { return $refuse }
  if ($null -eq $o -or $o -isnot [System.Management.Automation.PSCustomObject]) { return $refuse }
  $rb = $o.PSObject.Properties['rollingBack']
  if ($null -eq $rb -or $rb.Value -isnot [System.Management.Automation.PSCustomObject]) { return $refuse }
  $from = $rb.Value.PSObject.Properties['from']
  $to = $rb.Value.PSObject.Properties['to']
  if ($null -eq $from -or $null -eq $to -or $from.Value -isnot [string] -or $to.Value -isnot [string]) { return $refuse }
  if ($from.Value -cne $Installed -or $to.Value -cne $InstallerVersion) { return $refuse }
  return $null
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

# `nimbus stop` before 2026-12-08 terminated whatever PID gateway.json names, unchecked, and the
# helper runs whichever CLI is installed, possibly such an older one. Run it only when that PID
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

# What the owner reads when `nimbus stop` refused; $Said is what it printed. The desktop app was
# ended first, so this says where Nimbus stands. No full stop: the installer's box adds one.
function Get-NimbusStopRefusalText {
  param([string[]]$Said)
  $named = @($Said | Where-Object { $_ -like "An approved change is running: *" })
  $what = $(if ($named.Count -gt 0) { $named[0].Trim() } else { "An approved infrastructure change is running." })
  return "$what The Nimbus app was closed, but Nimbus itself was not stopped and goes on with the change. Run this again when it is done"
}

# Throws when any watched Nimbus process survived the stop: files are never copied over one.
function Assert-NoNimbusSurvivors {
  param([object[]]$Survivors)
  $left = @($Survivors | Where-Object { $_ })
  if ($left.Count -eq 0) { return }
  $what = ($left | ForEach-Object { "$($_.ProcessName) pid $($_.Id)" }) -join ', '
  throw "Nimbus is still running ($what) and could not be stopped. Run 'nimbus stop' (or end those processes), then run this installer again."
}

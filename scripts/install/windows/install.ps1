#Requires -Version 5.1
<#
.SYNOPSIS
  Nimbus installer for Windows (per-user, no admin).
.PARAMETER Yes
  Skip confirmation prompts.
.PARAMETER DryRun
  Print planned actions and exit without writing.
.PARAMETER FromRelease
  Download a release build (latest, or a specific version, e.g. "2.2.0")
  instead of using binaries staged beside this script.
.PARAMETER Local
  Require binaries staged beside this script (or under bin\); never fetch a
  release, even if none are found here.
.PARAMETER ChecksumsFile
  With -FromRelease <ver>: check the archive against this SHA256SUMS, already
  verified by the caller (nimbus update, Phase 9 slice 7b), instead of
  fetching one.
#>
[CmdletBinding()]
param(
  [switch]$Yes,
  [switch]$DryRun,
  [string]$FromRelease,
  [switch]$Local,
  [string]$ChecksumsFile
)

$ErrorActionPreference = "Stop"

# `#Requires -Version 5.1` above is INERT under `irm | iex` -- verified: on
# 5.1.26100.9168, `Invoke-Expression "#Requires -Version 7.0\`nWrite-Host RAN-ANYWAY"`
# still prints RAN-ANYWAY. This runtime check is the one that actually fires
# under iex. 5.1 is the floor because it's the version we support.
if ($PSVersionTable.PSVersion -lt [Version]"5.1") {
  throw "Nimbus requires Windows PowerShell 5.1 or later. Found $($PSVersionTable.PSVersion)."
}

# 5.1 does not reliably negotiate TLS 1.2 by default, and GitHub requires it.
# Guarded to PS < 6: PS 6+ negotiates TLS 1.2 itself, and
# [Net.ServicePointManager]::SecurityProtocol is a no-op / deprecated there.
if ($PSVersionTable.PSVersion.Major -lt 6) {
  [Net.ServicePointManager]::SecurityProtocol =
    [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
}

# Under `irm | iex` there is no script file, so every script-path variable is
# null. That is REMOTE mode, not an error -- the null-deref here was #1167.
$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot }
             elseif ($PSCommandPath) { Split-Path -Parent $PSCommandPath }
             else { $null }

$InstallDir = Join-Path $env:LOCALAPPDATA "Programs\Nimbus\bin"
$Repo = "nimbus-agent/Nimbus"
$Asset = "nimbus-headless-windows-x64.zip"

# Pinned fingerprint of the PRIMARY Nimbus release-signing key. Embedded so no
# keyserver is contacted at install time. NOTE: this is a RELIABILITY
# measure, not a stronger trust root -- an attacker who can swap this script
# can swap this key too. It defends a tampered release asset given an
# authentic script; nimbus-verify.ps1 (a release asset) is the
# real, out-of-band publisher-authenticity check.
$NimbusSigningFpr = "5A20457CCD8B53FFAA945240886ADA6B487CAB6E"
$NimbusSigningKey = @'
-----BEGIN PGP PUBLIC KEY BLOCK-----

mDMEafo5vhYJKwYBBAHaRw8BAQdAJ5GZYXl/HDGCuEDLnHgVMTuRJXhZ5fceSCmK
Qi6Jj8G0N05pbWJ1cyBBZ2VudCBSZWxlYXNlIFNpZ25pbmcgPHJlbGVhc2VAbmlt
YnVzLWFnZW50LmRldj6IkwQTFgoAOxYhBFogRXzNi1P/qpRSQIhq2mtIfKtuBQJp
+jm+AhsBBQsJCAcCAiICBhUKCQgLAgQWAgMBAh4HAheAAAoJEIhq2mtIfKtuwjIA
/2wheC2uO3pTNCKKwilgaMsU8GRzs0ujJzkWoankadqjAP9VWiYFI2isRbhZaWbD
v4twRB0VYQaD9dl4LBmZC+BBALgzBGn6Oc4WCSsGAQQB2kcPAQEHQB/G7FMHaU10
cf031erCIP4kVrwf+FhuTRAh3uDL7X/LiPUEGBYKACYWIQRaIEV8zYtT/6qUUkCI
atprSHyrbgUCafo5zgIbAgUJA8JnAACBCRCIatprSHyrbnYgBBkWCgAdFiEExPMx
6Rgnz4l8bEfvFWVUZU9KBjkFAmn6Oc4ACgkQFWVUZU9KBjnhLgEAiaC4VLnPq7F/
zlB+dF7ziR+F/OgB1glw+h9PrFzyMqYBAKRBn7vmY1bu6Y3PBmF6/7GDn3C6hDT4
q5uKE64QVrQLbtEA/AqKCepCe7jvFFZCdYtOzm7vnZJGUeeKrionBzqtSQSmAQDG
GZj8E1UHHwDCVM+4vVet/0q+U2Lgczx9nmZ2fjKlDw==
=4lgY
-----END PGP PUBLIC KEY BLOCK-----
'@

# WARNING: the call site below does `if (-not (Test-NimbusSignature ...))`.
# PowerShell functions implicitly return every unsuppressed pipeline output as
# a single (possibly multi-element) array. PowerShell only coerces a
# SINGLE-element array to bool by looking at that one element's own
# truthiness (so `-not @($false)` is `$true`, as expected) -- but an array of
# TWO OR MORE elements coerces to $true UNCONDITIONALLY, regardless of what
# those elements are, so `-not` on it is ALWAYS $false. That means a single
# stray unsuppressed write inside this function (a bare expression,
# `Write-Output`, an un-`| Out-Null`'d cmdlet call, etc.) ahead of the real
# `return $false` turns the pipeline output into a 2-element array, silently
# flips its truthiness, and the "if signature invalid, refuse to install"
# gate goes fail-OPEN. Keep every intermediate step suppressed (`| Out-Null`,
# or `[void]`) and end the function with exactly one bare `return
# $true`/`return $false`.
# Write-Warning/Write-Host write to the Warning/host streams, not the success
# (pipeline-output) stream, so they are safe to use unsuppressed for
# human-facing text without risking the array-coercion trap above.
function Write-SignatureSkipNotice {
  param([string]$Reason)
  # Say exactly what was and was not established. The sha256 manifest came
  # down the same channel as the archive, so it proves integrity, NOT
  # publisher authenticity -- do not let the output imply otherwise.
  Write-Warning $Reason
  Write-Warning "  Installed after SHA-256 verification only. The checksum manifest was"
  Write-Warning "  fetched over the same channel as the archive, so this proves the file"
  Write-Warning "  arrived intact -- NOT that Nimbus published it."
  Write-Warning "  To verify the publisher signature: install Gpg4win and PowerShell 7, download"
  Write-Warning "  nimbus-verify.ps1 from the same release page and run it; step by step:"
  Write-Warning "  https://nimbus-agent.dev/user-guide/verify-your-download/"
}

# Pure decision function over `gpg --status-fd 1 --verify` output lines: no
# gpg invocation, no network, no filesystem access. Exists so the VALIDSIG
# PARSING (which field is the primary fingerprint vs. the signing-subkey
# fingerprint) and the EXPKEYSIG/REVKEYSIG rejection can be unit-tested
# against canned/realistic gpg status lines -- including a real capture from
# `gpg --status-fd 1 --verify` against the actual published v2.3.0
# SHA256SUMS.asc and the real Nimbus signing key -- without ever running gpg
# and without any caller-suppliable trust anchor: $ExpectedFingerprint is
# always the module-private $NimbusSigningFpr constant at the one production
# call site below, never something a test (or an env var) can override. A
# fingerprint-override seam was deliberately refused elsewhere in this file
# for exactly that reason (it would compose with $env:NIMBUS_INSTALL_BASE_URL
# into a full verification bypass) -- this function does not reopen that; it
# only tests the PARSING half.
#
# VALIDSIG line layout (GPG 1.4+):
#   [GNUPG:] VALIDSIG <signing-fp> <date> <ts> <expire> <ver> <reserved>
#                     <pubkey-algo> <hash-algo> <sig-class> <primary-fp>
# Field 3 is the signing SUBKEY's fingerprint; the LAST field is the PRIMARY
# fingerprint, which is what $ExpectedFingerprint pins. The real Nimbus
# release key signs via a dedicated signing subkey, so a naive
# `-match "VALIDSIG $ExpectedFingerprint"` substring test anchors field 3 and
# would NEVER match a genuine signature -- mirrors
# scripts/release/nimbus-verify.ps1's field-extraction approach, not a
# substring match.
#
# Returns exactly one PSCustomObject (never zero, never more than one) --
# same array-coercion discipline as the rest of this file: Valid / Reason /
# PrimaryFingerprint, no intermediate unsuppressed pipeline output.
function Resolve-SignatureVerdict {
  param([string[]]$StatusLines, [string]$ExpectedFingerprint)

  $validsigLine = $StatusLines | Where-Object { $_ -match '^\[GNUPG:\] VALIDSIG' } | Select-Object -First 1
  $primaryFp = $null
  if ($validsigLine) {
    $fields = -split $validsigLine
    $primaryFp = $fields[$fields.Length - 1]
  }

  if ($primaryFp -and $primaryFp -eq $ExpectedFingerprint) {
    # GPG emits EXPKEYSIG/REVKEYSIG ALONGSIDE VALIDSIG, not instead of it, so
    # this must be checked independently of the fingerprint match above --
    # mirrors scripts/release/nimbus-verify.ps1's own expired/revoked guard
    # (`$out -match '\[GNUPG:\] (EXPKEYSIG|REVKEYSIG)'`) verbatim.
    if ($StatusLines -match '\[GNUPG:\] (EXPKEYSIG|REVKEYSIG)') {
      return [pscustomobject]@{ Valid = $false; Reason = "expired-or-revoked"; PrimaryFingerprint = $primaryFp }
    }
    return [pscustomobject]@{ Valid = $true; Reason = $null; PrimaryFingerprint = $primaryFp }
  }
  return [pscustomobject]@{ Valid = $false; Reason = "no-match"; PrimaryFingerprint = $primaryFp }
}

function Test-NimbusSignature {
  param([string]$Dir, [string]$Base)

  # Get-Command succeeds for a stub or broken shim; require that it actually runs.
  $gpgCmd = Get-Command gpg -ErrorAction SilentlyContinue
  if (-not $gpgCmd) {
    Write-SignatureSkipNotice "gpg not found -- SIGNATURE NOT CHECKED."
    return $true
  }
  # Same EAP relaxation as the import/verify block below, and here it is a
  # FAIL-OPEN guard, not just a crash guard. Under Windows PowerShell 5.1 any
  # stderr byte from a native command becomes a terminating NativeCommandError
  # while $ErrorActionPreference is "Stop" -- so a gpg that merely WARNS on
  # --version (an unsafe-permissions notice, a locale or config warning) would
  # throw, land in the catch below, and quietly downgrade this whole function
  # to "SIGNATURE NOT CHECKED" while the install proceeded. The runnability
  # check must key on the EXIT CODE, which is what it claims to test, not on
  # whether gpg happened to print something.
  $previousErrorActionPreference = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & gpg --version *>$null
    if ($LASTEXITCODE -ne 0) { throw "gpg exited $LASTEXITCODE" }
  } catch {
    Write-SignatureSkipNotice "gpg is present but not runnable -- SIGNATURE NOT CHECKED."
    return $true
  } finally {
    $ErrorActionPreference = $previousErrorActionPreference
  }

  $ascPath = Join-Path $Dir "SHA256SUMS.asc"
  try {
    Invoke-WebRequest -Uri "$Base/SHA256SUMS.asc" -OutFile $ascPath -UseBasicParsing
  } catch {
    Write-SignatureSkipNotice "SHA256SUMS.asc unavailable -- SIGNATURE NOT CHECKED."
    return $true
  }

  # A dedicated GNUPGHOME nested inside $Dir (the caller's already-tracked
  # $WorkDir) -- never $env:GNUPGHOME, which this function never reads or
  # sets. `--homedir` is used on every gpg invocation below instead of
  # exporting the environment variable, so the caller's inherited
  # $env:GNUPGHOME (if any) is never touched. Nesting under $Dir means the
  # top-level `finally { Remove-Item -Recurse -Force $work }` cleans this up
  # automatically -- no separate tracked path or cleanup arm needed. See the
  # comment on that `finally` block for why an inherited GNUPGHOME must never
  # be touched (install.sh had exactly this bug in an earlier draft).
  #
  # $sigHomeName is deliberately a bare, RELATIVE leaf name, never the full
  # $sigHome path, when it reaches --homedir below. Root cause of a real
  # windows-2022 CI failure against the published v2.3.0 assets (run
  # 31735428461): Git for Windows bundles an MSYS2-compiled gpg.exe, and
  # THAT gpg's own "is this --homedir absolute" check only recognizes a
  # leading "/" (POSIX form) -- confirmed empirically against real
  # Git-for-Windows gpg 2.4.8, both slash directions ("C:\Users\...\gnupg-sig"
  # and "C:/Users/...\gnupg-sig") fail identically. Not recognized as
  # absolute, gpg silently treats it as RELATIVE and prepends its own
  # (MSYS-translated) cwd, producing a nonexistent keyring resource.
  # `--import` then fails ("no writable keyring found"), which the `*>$null`
  # below silently swallows, so `--verify` runs against an unreachable
  # keyring, the pinned key is never imported, VALIDSIG never appears, and
  # this function returns $false -- exactly the observed
  # "signature verification failed - refusing to install." abort against a
  # genuinely valid signature. A native (non-MSYS) gpg build (e.g. Gpg4win)
  # has no such bug and resolves a Windows-style --homedir path fine either
  # way. The fix that works for BOTH gpg flavors without detecting which one
  # is installed: run gpg with $Dir as its working directory and pass a
  # RELATIVE homedir name -- ordinary relative-path resolution against the
  # real process cwd is correct under a native Win32 gpg.exe and an
  # MSYS-translated one alike, since it never exercises the broken
  # "is this string absolute" heuristic at all. Every other gpg argument
  # below (key/asc/sums paths) already works fine as an absolute Windows
  # path under both flavors -- confirmed empirically -- so only --homedir
  # needs this treatment.
  $sigHomeName = "gnupg-sig"
  $sigHome = Join-Path $Dir $sigHomeName
  New-Item -ItemType Directory -Path $sigHome -Force | Out-Null
  $keyPath = Join-Path $Dir "nimbus-signing-key.asc"
  # UTF8Encoding($false) == no BOM. Measured: PS 5.1 `Out-File`/`-Encoding
  # utf8` both emit a BOM (or UTF-16LE for plain Out-File) that `gpg --import`
  # cannot parse. Do not simplify this to Out-File, `>`, or a gpg pipeline.
  [System.IO.File]::WriteAllText($keyPath, $NimbusSigningKey, [System.Text.UTF8Encoding]::new($false))

  # $ErrorActionPreference is relaxed to "Continue" for EXACTLY these two gpg
  # calls, then restored. This is the fix for the windows-2022
  # `documented one-liner` failure against v2.3.0/v2.3.1 (runs 31767719056,
  # 31780941563, 31781383717), and the reason is a PowerShell behaviour, not a
  # gpg one:
  #
  # Windows PowerShell 5.1 wraps ANY output a native command writes to stderr
  # in a NativeCommandError record. Under the script-wide
  # `$ErrorActionPreference = "Stop"` set at the top of this file that record
  # is TERMINATING, so the first byte gpg writes to stderr aborts the whole
  # install -- and `*>$null` does NOT prevent it, because the record is raised
  # by the native-command wrapper rather than being part of the redirected
  # stream. Red/green-proved locally: with EAP=Stop the statement after the
  # import is never reached (FullyQualifiedErrorId NativeCommandError); with
  # EAP=Continue it is reached with exit 0. PowerShell 7 does not do this
  # conversion at all, which is the ENTIRE reason the pwsh leg of the smoke
  # workflow passed while the 5.1 leg failed on the same runner, in the same
  # job, seconds apart.
  #
  # What gpg was writing to stderr, and why it is harmless: gpg 2.x autostarts
  # a gpg-agent for keyring work, and the MSYS-compiled agent Git for Windows
  # ships binds POSIX AF_UNIX sockets under the homedir, where sun_path caps a
  # path at ~107 characters. On a windows-2022 runner the homedir resolves to
  #   /c/Users/runneradmin/AppData/Local/Temp/nimbus-<36-char-guid>/gnupg-sig
  # putting S.gpg-agent at 105 (fits) but S.gpg-agent.extra at 111 (does not).
  # The agent aborts, and gpg reports the opaque
  #   gpg: error running '/usr/bin/gpg-agent': exit status 2
  # Measured on the runner: BOTH shells hit this, and in BOTH the subsequent
  # keyring operation still succeeds -- the missing agent is genuinely
  # inconsequential here, because importing a PUBLIC key and verifying a
  # DETACHED signature touch no secret key. Only 5.1's stderr-to-terminating-
  # error conversion turned it fatal.
  #
  # --no-autostart is secondary, and is NOT what unbreaks this: it stops gpg
  # from spawning an agent that cannot bind its sockets in the first place, so
  # no orphaned agent process is left behind on a user's machine. It swaps one
  # stderr line for a quieter one ("no gpg-agent running in this session") --
  # which, on its own, still aborted 5.1 (run 31781383717). Verified against
  # the real published v2.3.1 SHA256SUMS/.asc with every agent killed first:
  # import exit 0, VALIDSIG present, primary fingerprint matching the pinned
  # key, zero gpg-agent processes after.
  #
  # Relaxing EAP here costs nothing: the trust decision below is made ONLY by
  # parsing --status-fd output for VALIDSIG in Resolve-SignatureVerdict, never
  # by whether these calls threw. A gpg that fails now yields no VALIDSIG and
  # is rejected on exactly the same path as before.
  $previousErrorActionPreference = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  Push-Location -LiteralPath $Dir
  try {
    & gpg --homedir $sigHomeName --no-autostart --quiet --import $keyPath *>$null
    $out = & gpg --homedir $sigHomeName --no-autostart --quiet --status-fd 1 --verify $ascPath (Join-Path $Dir "SHA256SUMS") 2>$null
  } finally {
    Pop-Location
    $ErrorActionPreference = $previousErrorActionPreference
  }

  # Parsing + trust decision both live in Resolve-SignatureVerdict now (see
  # its own doc comment for the VALIDSIG field layout and why the LAST field,
  # not field 3, is the primary fingerprint). $NimbusSigningFpr is the sole,
  # hardcoded, non-overridable expected fingerprint passed in here.
  $verdict = Resolve-SignatureVerdict -StatusLines $out -ExpectedFingerprint $NimbusSigningFpr

  if ($verdict.Valid) {
    Write-Host "OK: GPG signature verified ($NimbusSigningFpr)."
    return $true
  }
  if ($verdict.Reason -eq "expired-or-revoked") {
    Write-Warning "SHA256SUMS.asc signing key is expired or revoked -- refusing to install."
    return $false
  }
  Write-Warning "SHA256SUMS.asc did not verify against the pinned Nimbus key -- refusing to install."
  return $false
}

# An old MSI install set NIMBUS_DISTRIBUTION_CHANNEL=msi in the User environment and does not always
# clear it. This installer is a different channel, so that value is stale: left in place it makes
# `nimbus update` tell the user to download an .msi. Only the exact value 'msi' is stale; any other
# channel marker (winget, scoop, ...) belongs to somebody else and is left alone.
function Test-StaleMsiChannel {
  param([AllowNull()][string]$Value)
  return ($null -ne $Value -and $Value -ieq 'msi')
}

# The desktop app (Tauri NSIS) registers a per-user ARP entry keyed by its product name. It already
# ships the nimbus CLI, so a second, headless copy would only create two owners of one install.
# The test is the MSI's (nimbus.wxs RegistrySearch): the key's UninstallString is set and non-empty.
function Test-NimbusDesktopInstalled {
  param(
    [string]$ArpKeyPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Nimbus',
    [string]$ValueName = 'UninstallString'
  )
  if (-not (Test-Path -LiteralPath $ArpKeyPath)) { return $false }
  return (-not [string]::IsNullOrEmpty([string](Get-Item -LiteralPath $ArpKeyPath).GetValue($ValueName, $null)))
}

# ---- User PATH -------------------------------------------------------------------------------
# .NET's Environment.SetEnvironmentVariable with the User target reads the EXPANDED value and writes
# it back as REG_SZ, expanding every %VAR% entry the user had, for good. So the user PATH is read
# raw from HKCU\Environment, only our entry is added or removed, and REG_EXPAND_SZ is written only
# on a change. Test-PathSegmentEqual, Add-PathEntry and Remove-PathEntry are copies of
# packages/ui/src-tauri/nsis/nimbus-install-helper-lib.ps1's, Get-UserPathRaw of
# nimbus-install-helper.ps1's: this script is fetched alone (irm | iex) and cannot dot-source
# them. Set-UserPath and Send-NimbusEnvironmentChange are shared with uninstall.ps1.
# scripts/install/windows/user-path.test.ts holds every copy identical.
$UserEnvKey = 'HKCU:\Environment'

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

# The user PATH exactly as stored (%VAR% entries unexpanded), from $KeyPath (HKCU:\Environment).
function Get-UserPathRaw {
  param([string]$KeyPath)
  if (-not (Test-Path -LiteralPath $KeyPath)) { return '' }
  return [string](Get-Item -LiteralPath $KeyPath).GetValue('Path', $null, 'DoNotExpandEnvironmentNames')
}

# Broadcasts WM_SETTINGCHANGE so already-open Explorer / shells pick up the new PATH. Add-Type is
# blocked under Constrained Language Mode (WDAC/AppLocker); the registry value is already written,
# so only the live-session refresh is lost.
function Send-NimbusEnvironmentChange {
  try {
    $signature = @'
[DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Auto)]
public static extern IntPtr SendMessageTimeout(
  IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam,
  uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
'@
    $type = Add-Type -MemberDefinition $signature -Name 'NimbusEnvBroadcast' -Namespace Win32 -PassThru
    [UIntPtr]$result = [UIntPtr]::Zero
    $type::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, "Environment", 0x0002, 5000, [ref]$result) | Out-Null
  } catch {
    Write-Warning "Could not broadcast environment change (likely Constrained Language Mode). PATH was updated successfully -- open a new shell to pick it up."
  }
}

# Applies a Remove/Add-PathEntry result: writes REG_EXPAND_SZ and broadcasts, only on a change.
function Set-UserPath {
  param([string]$KeyPath, [object]$Edit)
  if (-not $Edit.Changed) { return }
  Set-ItemProperty -LiteralPath $KeyPath -Name Path -Value $Edit.Path -Type ExpandString
  Send-NimbusEnvironmentChange
}

# Preflight a cmdlet this script depends on, with an actionable message --
# mirrors install.sh's require_cmd. Do not let the user see a raw
# "term not recognized" error.
function Assert-NimbusCommand {
  param([string]$Name)
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "'$Name' is required to download a release but is unavailable in this PowerShell session. Download the release manually and run install.ps1 -Local from inside it instead."
  }
}

# Nimbus processes whose executable lives inside $InstallDir (the gateway, a CLI such as a TUI
# session, the sandbox helper and its children). Windows will not let a running image be
# overwritten, so each of these has to be gone before any file is replaced. This script's own
# process is excluded. A process whose path cannot be read is ignored (it cannot be a Nimbus
# binary we are able to stop anyway).
#
# Phase 9 slice 7b: `nimbus update` runs this script from the installed nimbus.exe, which waits for
# it. It names itself in NIMBUS_INSTALL_PARENT_PID and is left running (the atomic swap below
# renames a running image aside). Only when the value is a number AND that process IS this
# install's nimbus.exe: a stray value can never spare a gateway.
function Get-NimbusInstallProcesses {
  param([string]$InstallDir)
  $prefix = $InstallDir.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
  $cli = Join-Path $InstallDir "nimbus.exe"
  $parent = 0
  if (-not [int]::TryParse("$env:NIMBUS_INSTALL_PARENT_PID", [ref]$parent)) { $parent = 0 }
  return @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
    # Read once: a process that ends between two reads has no path at the second one.
    $path = $_.Path
    $_.Id -ne $PID -and $path -and $path.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase) -and
      -not ($parent -gt 0 -and $_.Id -eq $parent -and $path -ieq $cli)
  })
}

function Wait-NimbusProcessExit {
  param([string]$InstallDir, [int]$TimeoutSec)
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  do {
    $left = @(Get-NimbusInstallProcesses -InstallDir $InstallDir)
    if ($left.Count -eq 0) { return $left }
    Start-Sleep -Milliseconds 250
  } while ((Get-Date) -lt $deadline)
  return @(Get-NimbusInstallProcesses -InstallDir $InstallDir)
}

# Runs `nimbus stop` and returns why Nimbus refused, or $null. It refuses (exit code 3) while an
# approved infrastructure change runs: ending it would leave that change half done. Any other
# failure is left to the caller's wait for the processes.
function Get-NimbusStopRefusal {
  param([string]$Cli)
  # Native stderr is a terminating error on 5.1 under EAP=Stop, and a CLI that does not even start
  # leaves $LASTEXITCODE as it was.
  $previous = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  $global:LASTEXITCODE = 0
  $out = @()
  try { $out = @(& $Cli stop 2>&1 | ForEach-Object { "$_" }) } catch { Write-Verbose "nimbus stop failed: $_" } finally { $ErrorActionPreference = $previous }
  if ($global:LASTEXITCODE -ne 3) { return $null }
  $named = @($out | Where-Object { $_ -like "An approved change is running: *" })
  if ($named.Count -gt 0) { return $named[0].Trim() }
  return "An approved infrastructure change is running."
}

# Stops every Nimbus process running from $InstallDir BEFORE the first file is touched.
# Order: `nimbus stop` through the already-installed CLI (graceful: the gateway drains and removes
# its state file), a bounded wait, then -- only after saying so -- Stop-Process -Force on whatever
# is left. If Nimbus refuses, or something still holds the install dir, this THROWS, and the caller
# has not copied anything yet. Returns an object whose GatewayWasRunning drives the "start it again"
# note.
function Stop-NimbusForInstall {
  param([string]$InstallDir, [int]$GraceSec = 20, [int]$ForceSec = 10)
  $running = @(Get-NimbusInstallProcesses -InstallDir $InstallDir)
  $result = [pscustomobject]@{ GatewayWasRunning = $false; Stopped = 0 }
  if ($running.Count -eq 0) { return $result }
  $result.GatewayWasRunning = [bool]($running | Where-Object { $_.ProcessName -ieq 'nimbus-gateway' })
  $pids = ($running | ForEach-Object { $_.Id }) -join ', '
  Write-Host "Nimbus is running (pid $pids); stopping it before the upgrade..."

  $cli = Join-Path $InstallDir "nimbus.exe"
  if ($result.GatewayWasRunning -and (Test-Path -LiteralPath $cli)) {
    $refusal = Get-NimbusStopRefusal -Cli $cli
    if ($refusal) {
      throw "Nimbus was not stopped. $refusal Re-run this installer when it is done. Nothing was changed."
    }
  }
  $left = @(Wait-NimbusProcessExit -InstallDir $InstallDir -TimeoutSec $GraceSec)
  if ($left.Count -gt 0) {
    $leftPids = ($left | ForEach-Object { "$($_.ProcessName) pid $($_.Id)" }) -join ', '
    Write-Warning "Nimbus did not exit within $GraceSec s ($leftPids); stopping it forcibly. In-flight work in that process is lost."
    foreach ($p in $left) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
    $left = @(Wait-NimbusProcessExit -InstallDir $InstallDir -TimeoutSec $ForceSec)
  }
  if ($left.Count -gt 0) {
    $leftPids = ($left | ForEach-Object { "$($_.ProcessName) pid $($_.Id)" }) -join ', '
    throw "Nimbus is still running ($leftPids) and could not be stopped. Run 'nimbus stop' (or end those processes), then re-run this installer. Nothing was changed."
  }
  $result.Stopped = $running.Count
  return $result
}

# Exclusive per-install-dir lock: a lock file opened with no sharing and deleted on close, so a
# second installer for the same directory fails here, before it touches any file, and a crashed
# installer leaves no stale lock (the OS closes the handle). Dispose the returned stream to release.
function Lock-NimbusInstallDir {
  param([string]$InstallDir)
  $path = Join-Path $InstallDir ".nimbus-install.lock"
  try {
    return New-Object System.IO.FileStream(
      $path,
      [System.IO.FileMode]::OpenOrCreate,
      [System.IO.FileAccess]::ReadWrite,
      [System.IO.FileShare]::None,
      1,
      [System.IO.FileOptions]::DeleteOnClose)
  } catch {
    throw "Another Nimbus installer is using $InstallDir right now. Wait for it to finish, then re-run this installer. Nothing was changed."
  }
}

# All-or-nothing replacement of the files in $Files (an ordered dictionary: file name in
# $InstallDir -> source path). Phase 1 stages every source beside its target as "<name>.new"; a
# failure there deletes the staged copies and throws with the install untouched. Phase 2 renames
# each existing target to "<name>.old" and the staged copy into place; a failure there puts every
# target back from its ".old" and throws, so the install is never part new, part old. A locked
# target fails the rename in phase 2 (no share-delete), which is the case this guards. The ".old"
# files are deleted only after every swap succeeded.
function Install-NimbusFilesAtomic {
  param([string]$InstallDir, $Files)
  # Every failure below must be terminating even when a caller runs with a laxer preference.
  $ErrorActionPreference = "Stop"
  $names = @($Files.Keys)
  foreach ($n in $names) {
    foreach ($ext in '.new', '.old') {
      Remove-Item -LiteralPath (Join-Path $InstallDir ($n + $ext)) -Force -ErrorAction SilentlyContinue
    }
  }
  try {
    foreach ($n in $names) {
      Copy-Item -LiteralPath $Files[$n] -Destination (Join-Path $InstallDir ($n + '.new')) -Force
    }
  } catch {
    foreach ($n in $names) { Remove-Item -LiteralPath (Join-Path $InstallDir ($n + '.new')) -Force -ErrorAction SilentlyContinue }
    throw "Could not stage the new Nimbus files ($($_.Exception.Message)). Nothing was changed."
  }
  $swapped = @()
  try {
    foreach ($n in $names) {
      $dest = Join-Path $InstallDir $n
      $had = Test-Path -LiteralPath $dest
      $entry = [pscustomobject]@{ Name = $n; Had = $had; Placed = $false }
      $swapped += $entry
      if ($had) { Move-Item -LiteralPath $dest -Destination ($dest + '.old') -Force }
      Move-Item -LiteralPath ($dest + '.new') -Destination $dest -Force
      $entry.Placed = $true
    }
  } catch {
    $reason = $_.Exception.Message
    # Every recovery step is checked: a file can be held open again by the time we roll back (a CLI
    # started after its swap -- Windows will not delete a mapped executable), and claiming "restored"
    # over a mixed-version directory is exactly the failure this function exists to prevent.
    $unrestored = @()
    foreach ($s in $swapped) {
      $dest = Join-Path $InstallDir $s.Name
      try {
        if ($s.Placed) { Remove-Item -LiteralPath $dest -Force }
        if ($s.Had -and (Test-Path -LiteralPath ($dest + '.old'))) {
          Move-Item -LiteralPath ($dest + '.old') -Destination $dest -Force
        }
      } catch {
        $unrestored += "$($s.Name) ($($_.Exception.Message))"
      }
    }
    foreach ($n in $names) { Remove-Item -LiteralPath (Join-Path $InstallDir ($n + '.new')) -Force -ErrorAction SilentlyContinue }
    if ($unrestored.Count -gt 0) {
      # Keep every remaining .old backup: it is the only copy of the previous version.
      throw ("Could not replace the Nimbus files ($reason), and the rollback is INCOMPLETE for: " +
        ($unrestored -join '; ') + ". The previous versions are kept as '<name>.old' in $InstallDir. " +
        "Close every Nimbus process (nimbus stop), then re-run this installer.")
    }
    throw "Could not replace the Nimbus files ($reason). The previous install was restored; nothing was changed."
  }
  foreach ($n in $names) {
    Remove-Item -LiteralPath (Join-Path $InstallDir ($n + '.old')) -Force -ErrorAction SilentlyContinue
  }
}

function Resolve-LatestTag {
  # Follow the /releases/latest redirect. No GitHub API: unauthenticated it is
  # 60 req/hour per IP, shared across CI runners.
  param([string]$Repo)
  $r = Invoke-WebRequest -Uri "https://github.com/$Repo/releases/latest" `
                          -MaximumRedirection 5 -UseBasicParsing
  # 5.1 exposes ResponseUri on BaseResponse (a System.Net.HttpWebResponse);
  # 7+ exposes RequestMessage.RequestUri instead (BaseResponse is a
  # System.Net.Http.HttpResponseMessage there, with no ResponseUri property).
  # Probe both -- reaching for RequestMessage unconditionally null-derefs on
  # 5.1, the same bug class this task exists to fix.
  $uri = if ($r.BaseResponse.PSObject.Properties.Name -contains 'ResponseUri') {
    $r.BaseResponse.ResponseUri
  } elseif ($r.BaseResponse.RequestMessage) {
    $r.BaseResponse.RequestMessage.RequestUri
  } else {
    $null
  }
  if (-not $uri) { throw "Could not resolve the redirected release URL." }
  return ($uri.ToString().TrimEnd('/') -split '/')[-1]
}

# Downloads, sha256-verifies, and extracts a release build. Returns the
# extracted directory. Throws on any failure.
#
# $WorkDir is created by the CALLER (via its own New-Item), before this
# function is invoked -- never inside here. That is deliberate: this
# function can throw at several points (a failed download, a checksum
# mismatch, a future failed signature check), and if the temp dir were only
# assigned to the caller's cleanup variable on a SUCCESSFUL return, every one
# of those throw paths would leak it (the caller's `finally` would find its
# tracking variable still $null and remove nothing). Assigning it in the
# caller immediately after creation means the `finally` always knows what to
# remove, regardless of where inside this function things go wrong.
function Get-NimbusRelease {
  param([string]$Version, [string]$WorkDir)

  Assert-NimbusCommand -Name "Invoke-WebRequest"
  Assert-NimbusCommand -Name "Expand-Archive"
  Assert-NimbusCommand -Name "Get-FileHash"

  $tag = if ($Version) {
    "v" + $Version.TrimStart('v')
  } else {
    # Resolution is the one network step with no fallback, so its failure
    # message must name the escape hatch: -FromRelease skips resolution
    # entirely, which is what a proxied or policy-restricted machine needs.
    try {
      Resolve-LatestTag -Repo $Repo
    } catch {
      throw "Could not resolve the latest release tag (network, proxy or firewall). Re-run with an explicit version to skip resolution: -FromRelease 2.2.0"
    }
  }
  $base = if ($env:NIMBUS_INSTALL_BASE_URL) { $env:NIMBUS_INSTALL_BASE_URL }
          else { "https://github.com/$Repo/releases/download/$tag" }

  $zip = Join-Path $WorkDir $Asset
  $sumsPath = Join-Path $WorkDir "SHA256SUMS"

  Write-Host "Downloading $Asset ($tag)..."
  # Windows PowerShell 5.1's Invoke-WebRequest renders a console progress bar
  # PER CHUNK by default -- a well-documented, severe throughput bottleneck on
  # larger files (measured directly: an ~80 MB download over a local server
  # took ~23s with the default progress rendering vs. ~0.1s with it
  # suppressed -- roughly 180x). This is a real fix for a real user on this
  # supported runtime fetching a ~50-80 MB release archive, not a CI-only
  # workaround: PS7's Invoke-WebRequest does not render progress the same
  # way, so this is a no-op there, harmless either way, and always restored
  # afterward so it never leaks into anything the caller does next.
  $previousProgressPreference = $ProgressPreference
  $ProgressPreference = "SilentlyContinue"
  try {
    Invoke-WebRequest -Uri "$base/$Asset"     -OutFile $zip      -UseBasicParsing
    if ($ChecksumsFile) {
      # nimbus update verified this copy's Ed25519 signature for this tag; a second copy fetched
      # here would be checked by nothing stronger.
      Copy-Item -LiteralPath $ChecksumsFile -Destination $sumsPath
    } else {
      Invoke-WebRequest -Uri "$base/SHA256SUMS" -OutFile $sumsPath -UseBasicParsing
    }
  } finally {
    $ProgressPreference = $previousProgressPreference
  }

  $actual = (Get-FileHash -Path $zip -Algorithm SHA256).Hash.ToLowerInvariant()

  # Exact, CASE-SENSITIVE field match on BOTH the hash and the filename --
  # never a regex/substring match, and never PowerShell's default `-eq`
  # (which is case-INSENSITIVE for strings: "ABC.ZIP" -eq "abc.zip" is
  # $true). A checksum manifest with a case-varied duplicate entry is never
  # legitimate, so more than one matching line is a REJECTION, not a
  # first-match-wins race -- an attacker who controls a mirror/proxy could
  # otherwise prepend a shadow line (e.g. an uppercase-named entry hashing a
  # tampered archive) ahead of the genuine line and have the tampered build
  # "verify". The real SHA256SUMS format is
  # "<64-hex-hash><two spaces><filename>", no "*" marker.
  # Named $checksumMatches, deliberately NOT $matches: PowerShell variable
  # names are case-insensitive, and $Matches is the automatic variable that
  # -match/-notmatch populate as a side effect -- reusing that name here
  # would have the -notmatch check below silently clobber our own result
  # before it's read on the next line.
  $checksumMatches = @(Get-Content -Path $sumsPath | ForEach-Object {
    $fields = $_ -split '\s+', 2
    if ($fields.Length -eq 2 -and $fields[1] -ceq $Asset) { $fields[0].ToLowerInvariant() }
  })
  if ($checksumMatches.Length -ne 1 -or $checksumMatches[0] -notmatch '^[0-9a-f]{64}$') {
    throw "sha256 checksum mismatch for $Asset - refusing to install."
  }
  if ($checksumMatches[0] -ne $actual) {
    throw "sha256 checksum mismatch for $Asset - refusing to install."
  }
  Write-Host "OK: sha256 verified."

  if ($ChecksumsFile) {
    Write-Host "OK: SHA256SUMS signature checked by the caller (Ed25519, $tag)."
  } elseif (-not (Test-NimbusSignature -Dir $WorkDir -Base $base)) {
    throw "signature verification failed - refusing to install."
  }

  $dest = Join-Path $WorkDir "extracted"
  Expand-Archive -Path $zip -DestinationPath $dest -Force
  return $dest
}

# Locate binaries staged beside this script (or under bin\, for tarball-style
# layouts). $BinaryRoot also doubles as the base for the sqlite-vec lookup
# below, and is re-pointed at the extracted release directory in remote mode.
$NimbusSrc  = $null
$GatewaySrc = $null
$BinaryRoot = $ScriptDir
$HaveLocal  = $false
if ($ScriptDir) {
  $NimbusSrc  = Join-Path $ScriptDir "nimbus.exe"
  $GatewaySrc = Join-Path $ScriptDir "nimbus-gateway.exe"
  if (-not (Test-Path $NimbusSrc) -or -not (Test-Path $GatewaySrc)) {
    $NimbusSrc  = Join-Path $ScriptDir "bin\nimbus.exe"
    $GatewaySrc = Join-Path $ScriptDir "bin\nimbus-gateway.exe"
  }
  $HaveLocal = (Test-Path $NimbusSrc) -and (Test-Path $GatewaySrc)
}

if ($Local -and $FromRelease) {
  throw "-Local and -FromRelease are mutually exclusive."
}
# -ChecksumsFile names the checksums of ONE release, so it needs that release named.
if ($ChecksumsFile) {
  if (-not $FromRelease) { throw "-ChecksumsFile needs -FromRelease <ver>." }
  if (-not (Test-Path -LiteralPath $ChecksumsFile -PathType Leaf)) { throw "-ChecksumsFile $ChecksumsFile is not a file." }
}

# An explicit -FromRelease always forces remote mode, even when binaries are
# staged beside the script -- release.yml ships install.ps1 INSIDE
# nimbus-headless-windows-x64.zip alongside the binaries it unpacks with, so
# without this a user who extracts 2.2.0 and runs
# `.\install.ps1 -FromRelease 2.3.0` would silently install 2.2.0 instead.
$NeedFetch = $FromRelease -or ((-not $HaveLocal) -and (-not $Local))

# The desktop app already includes the CLI: refuse on every path (dry run, fetch, local) before
# anything is downloaded, prompted for, stopped or swapped.
if (Test-NimbusDesktopInstalled) {
  throw "The Nimbus desktop app is installed and already includes the nimbus CLI. Uninstall the desktop app first if you want a CLI-only install."
}

# -DryRun must "print planned actions and exit" -- touching nothing,
# including the network. Handle the remote-fetch case here, before
# Get-NimbusRelease (which downloads, verifies, and extracts) ever runs.
if ($DryRun -and $NeedFetch) {
  Write-Host "About to install Nimbus (dry run):"
  if ($FromRelease) {
    $tag = "v" + $FromRelease.TrimStart('v')
    $base = if ($env:NIMBUS_INSTALL_BASE_URL) { $env:NIMBUS_INSTALL_BASE_URL }
            else { "https://github.com/$Repo/releases/download/$tag" }
    Write-Host "  Would download:  $base/$Asset"
    Write-Host "  Would verify against: $base/SHA256SUMS"
  } else {
    Write-Host "  Would resolve the latest release tag from https://github.com/$Repo/releases/latest,"
    Write-Host "  then download and sha256-verify the matching release asset."
  }
  Write-Host "(-DryRun; no changes made, no network request performed)"
  exit 0
}

# $work is the top-level temp tree this script creates via its own New-Item
# call -- assigned HERE, immediately after creation, and BEFORE
# Get-NimbusRelease (which can throw at several points: a failed download, a
# checksum mismatch, a failed signature check) is ever invoked. That
# ordering matters: if $work were instead only assigned from
# Get-NimbusRelease's return value (i.e. after it succeeds), any throw
# inside that function would leave $work still $null here and the `finally`
# below would remove nothing, leaking the directory on every failure path
# but the happy one. It is the ONLY thing this finally block removes --
# never a path or environment variable inherited from the caller.
# (install.sh's cleanup trap had exactly this class of bug in a different
# form: an earlier version also removed $GNUPGHOME, an INHERITED env var the
# script never sets, which destroyed real user GPG keyrings whenever one was
# exported. Fixed there by deleting that arm entirely; never reintroduced
# here.)
$work = $null
try {
  if ($NeedFetch) {
    $work = Join-Path ([System.IO.Path]::GetTempPath()) ("nimbus-" + [Guid]::NewGuid())
    New-Item -ItemType Directory -Path $work -Force | Out-Null
    $dest = Get-NimbusRelease -Version $FromRelease -WorkDir $work
    $BinaryRoot = $dest
    $NimbusSrc  = Join-Path $BinaryRoot "nimbus.exe"
    $GatewaySrc = Join-Path $BinaryRoot "nimbus-gateway.exe"
    if (-not (Test-Path $NimbusSrc) -or -not (Test-Path $GatewaySrc)) {
      $NimbusSrc  = Join-Path $BinaryRoot "bin\nimbus.exe"
      $GatewaySrc = Join-Path $BinaryRoot "bin\nimbus-gateway.exe"
    }
  }

  if (-not $NimbusSrc -or -not $GatewaySrc -or -not (Test-Path $NimbusSrc) -or -not (Test-Path $GatewaySrc)) {
    throw "Cannot locate 'nimbus.exe' or 'nimbus-gateway.exe' beside this script, and no release could be fetched."
  }

  # Windows sandbox helper (AppContainer + ACL grants + Job Object + CreateProcessW). Unlike
  # vec0.dll below, this one is REQUIRED, not optional: win32.ts resolves it at
  # join(dirname(process.execPath), "nimbus-sandbox-helper.exe"), and the runner refuses to spawn
  # any connector unconfined when it is missing (fail-closed, I15) -- a missing vec0.dll only
  # disables semantic memory, but a missing helper disables every connector. Fail the install
  # loudly here rather than silently producing a Nimbus that can never run a connector.
  $HelperSrc = @(
    (Join-Path $BinaryRoot "nimbus-sandbox-helper.exe"),
    (Join-Path $BinaryRoot "bin\nimbus-sandbox-helper.exe")
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $HelperSrc) {
    throw ("Cannot locate 'nimbus-sandbox-helper.exe' beside the Nimbus binaries. The sandbox " +
      "helper is REQUIRED -- without it every connector spawn refuses to run unsandboxed " +
      "(fail-closed, I15). This release artifact is missing it; aborting the install rather " +
      "than producing one that cannot run any connector.")
  }

  # sqlite-vec loadable extension. The gateway looks for it beside its own executable, so it has to
  # be installed into the same directory. Optional: absent on an unsupported platform, which
  # disables semantic memory and nothing else.
  $Vec0Src = @(
    (Join-Path $BinaryRoot "vec0.dll"),
    (Join-Path $BinaryRoot "bin\vec0.dll")
  ) | Where-Object { Test-Path $_ } | Select-Object -First 1

  Write-Host "About to install Nimbus:"
  $binaryList = @($NimbusSrc, $GatewaySrc, $HelperSrc)
  if ($Vec0Src) { $binaryList += $Vec0Src }
  Write-Host "  Binaries: $($binaryList -join ', ')"
  Write-Host "  -> into:  $InstallDir"
  Write-Host "  Update User PATH (registry: HKCU\Environment)"

  if ($DryRun) {
    Write-Host "(--DryRun; no changes made)"
    exit 0
  }

  if (-not $Yes) {
    $answer = Read-Host "Continue? [y/N]"
    if ($answer -notmatch '^(y|yes)$') { Write-Host "Aborted."; exit 1 }
  }

  if (-not (Test-Path $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  }

  # One installer per install dir, held from before the stop through the swap and its cleanup
  # (released in the finally below): two installers would share the '<name>.new' / '<name>.old'
  # paths and could delete each other's staging files and backups.
  $installLock = Lock-NimbusInstallDir -InstallDir $InstallDir

  if ((Test-Path (Join-Path $InstallDir "nimbus.exe")) -and -not $Yes) {
    $answer2 = Read-Host "Existing install detected. Overwrite? [y/N]"
    if ($answer2 -notmatch '^(y|yes)$') { Write-Host "Aborted."; exit 1 }
  }

  # Windows will not overwrite a running executable, and copying file by file used to leave a new
  # nimbus.exe beside the old gateway, helper and vec0.dll. So: stop anything running from the
  # install dir first (nothing is touched if that is impossible), then replace every file
  # all-or-nothing.
  $stopResult = Stop-NimbusForInstall -InstallDir $InstallDir

  $installFiles = [ordered]@{
    "nimbus.exe"                = $NimbusSrc
    "nimbus-gateway.exe"        = $GatewaySrc
    "nimbus-sandbox-helper.exe" = $HelperSrc
  }
  if ($Vec0Src) { $installFiles["vec0.dll"] = $Vec0Src }
  Install-NimbusFilesAtomic -InstallDir $InstallDir -Files $installFiles

  # Add the install dir to the User PATH (idempotent; see "User PATH" above). The registry, and so
  # HKCU\Environment, exists only on Windows: pwsh elsewhere (the Linux CI leg) skips the edit.
  if (Test-Path -LiteralPath $UserEnvKey) {
    Set-UserPath -KeyPath $UserEnvKey -Edit (Add-PathEntry (Get-UserPathRaw -KeyPath $UserEnvKey) $InstallDir)
  } else {
    Write-Warning "$UserEnvKey was not found, so the User PATH was not changed. Add $InstallDir to your PATH yourself."
  }

  # Drop a stale channel marker left by an old MSI install (see Test-StaleMsiChannel), from the
  # registry (User scope) and from this process.
  if (Test-StaleMsiChannel ([Environment]::GetEnvironmentVariable("NIMBUS_DISTRIBUTION_CHANNEL", "User"))) {
    [Environment]::SetEnvironmentVariable("NIMBUS_DISTRIBUTION_CHANNEL", $null, "User")
    Write-Host "Removed stale NIMBUS_DISTRIBUTION_CHANNEL=msi (left by an old MSI install) from your User environment."
  }
  if (Test-StaleMsiChannel $env:NIMBUS_DISTRIBUTION_CHANNEL) {
    Remove-Item Env:NIMBUS_DISTRIBUTION_CHANNEL -ErrorAction SilentlyContinue
  }
  # The MSI's own marker (scripts/windows/nimbus.wxs) means an MSI product is still registered for
  # this bin directory. With the stale channel value cleared above, `nimbus update` checks GitHub
  # releases (the gateway honours `msi` only while BOTH the value and this marker exist), but
  # uninstalling that MSI later would remove the files this installer just wrote -- so say so
  # instead of leaving two owners silently.
  if ((Get-ItemProperty -Path 'HKCU:\Software\Nimbus' -Name 'installed' -ErrorAction SilentlyContinue).installed -eq 1) {
    Write-Warning "An older Nimbus MSI is still registered (Apps & features > Nimbus). 'nimbus update' now checks GitHub releases, but uninstalling that MSI later would delete the files this installer just wrote. Uninstall it now, then re-run this installer."
  }

  Write-Host ""
  Write-Host "OK: Nimbus installed."
  Write-Host "  Open a new shell, then run: nimbus --version"
  if ($stopResult.GatewayWasRunning) {
    Write-Host "  The Nimbus gateway was running and was stopped for the upgrade. It is NOT restarted"
    Write-Host "  automatically: run 'nimbus start' to use the new version."
  }
} finally {
  if ($installLock) { $installLock.Dispose() }
  if ($work -and (Test-Path $work)) {
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
  }
}

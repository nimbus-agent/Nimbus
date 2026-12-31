import type { ManagedInstall } from "./managed-install.ts";
import { windowsPowerShell } from "./script-update.ts";

/**
 * Scoop updates nothing while a program runs from the app's folder (`test_running_process` in its
 * `lib/install.ps1`), and this CLI is such a program. So the update is handed to a Windows
 * PowerShell in the same console that waits for this CLI to end.
 *
 * It is started by another PowerShell, not by this CLI: on Windows the runtime ends its own children
 * together with itself, and a grandchild is not one of them (measured 2026-12-31).
 *
 * Both scripts are fixed text. What differs from run to run comes through environment variables.
 */
export const HANDOVER_ENV = {
  pid: "NIMBUS_HANDOVER_PID",
  scoop: "NIMBUS_HANDOVER_SCOOP",
  cli: "NIMBUS_HANDOVER_CLI",
  version: "NIMBUS_HANDOVER_VERSION",
  restart: "NIMBUS_HANDOVER_RESTART",
  powershell: "NIMBUS_HANDOVER_POWERSHELL",
} as const;

const FLAGS =
  "-NoProfile -NonInteractive -ExecutionPolicy Bypass -OutputFormat Text -EncodedCommand";

const UPDATE_SCRIPT = String.raw`
$ProgressPreference = 'SilentlyContinue'
$waitFor = $env:NIMBUS_HANDOVER_PID
$scoop = $env:NIMBUS_HANDOVER_SCOOP
$cli = $env:NIMBUS_HANDOVER_CLI
$old = $env:NIMBUS_HANDOVER_VERSION
$restart = $env:NIMBUS_HANDOVER_RESTART -eq '1'
# The gateway started below must not inherit them.
Remove-Item Env:NIMBUS_HANDOVER_*
$caller = Get-Process -Id $waitFor -ErrorAction SilentlyContinue
$gone = ($null -eq $caller) -or $caller.WaitForExit(30000)
Write-Host ''
if ($gone) {
  # Scoop looks for new versions only every three hours by itself.
  & $scoop update
  & $scoop update nimbus
  $now = [regex]::Match((& $cli --version | Out-String), '\d+\.\d+\.\d+\S*').Value
  if ($now -eq '') { Write-Host 'The updated nimbus does not run. Try: scoop update nimbus --force' }
  elseif ($now -eq $old) { Write-Host "Nimbus is still $old. Scoop says why above, or does not have the new version yet." }
  else { Write-Host "Updated to $now." }
} else {
  Write-Host 'The nimbus command did not end, so nothing was updated.'
}
if ($restart) {
  & $cli start --no-wizard
  if ($LASTEXITCODE -ne 0) { Write-Host 'The gateway did not start again. Run: nimbus start' }
}
Write-Host 'nimbus update is done.'
`;

const encoded = (script: string): string => Buffer.from(script, "utf16le").toString("base64");

const LAUNCH_SCRIPT = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
Start-Process -NoNewWindow -FilePath $env:NIMBUS_HANDOVER_POWERSHELL -ArgumentList '${FLAGS} ${encoded(UPDATE_SCRIPT)}'
`;

/** The command that hands the update over; it ends as soon as the other PowerShell runs. */
export function scoopHandover(
  install: ManagedInstall,
  currentVersion: string,
  restart: boolean,
  callerPid: number,
  env: Readonly<Record<string, string | undefined>>,
): { command: string; args: string[]; env: Record<string, string | undefined> } {
  const ps = windowsPowerShell(env);
  return {
    command: ps.command,
    args: [...FLAGS.split(" "), encoded(LAUNCH_SCRIPT)],
    env: {
      ...ps.env,
      [HANDOVER_ENV.pid]: String(callerPid),
      [HANDOVER_ENV.scoop]: install.program,
      [HANDOVER_ENV.cli]: install.cli,
      [HANDOVER_ENV.version]: currentVersion,
      [HANDOVER_ENV.restart]: restart ? "1" : "0",
      [HANDOVER_ENV.powershell]: ps.command,
    },
  };
}

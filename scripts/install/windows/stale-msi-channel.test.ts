import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const pwsh = Bun.which("pwsh") ?? Bun.which("powershell");
const skip = !pwsh;
setDefaultTimeout(30_000);

const INSTALL_PS1 = join(import.meta.dir, "install.ps1");
const src = readFileSync(INSTALL_PS1, "utf8");

// BUG-06: a stale User-scope NIMBUS_DISTRIBUTION_CHANNEL=msi from an old MSI made `nimbus update`
// say "download the latest .msi" for an install.ps1 install. install.ps1 must clear it.
test("install.ps1 clears a stale User-scope msi channel marker, and only that value", () => {
  expect(src).toContain("function Test-StaleMsiChannel");
  expect(src).toMatch(/SetEnvironmentVariable\("NIMBUS_DISTRIBUTION_CHANNEL", \$null, "User"\)/);
  // Guarded by the predicate: never an unconditional wipe of someone else's channel marker.
  expect(src).toMatch(
    /if \(Test-StaleMsiChannel \(\[Environment\]::GetEnvironmentVariable\("NIMBUS_DISTRIBUTION_CHANNEL", "User"\)\)\)/,
  );
});

// An MSI product still registered over the same bin dir (seen live: a 6.0.1 MSI under an
// install.ps1 11.22.0) keeps `nimbus update` on the msi channel, and uninstalling it later would
// delete this installer's files — install.ps1 must warn rather than leave two owners silently.
test("install.ps1 warns when an older Nimbus MSI is still registered", () => {
  expect(src).toMatch(
    /Get-ItemProperty -Path 'HKCU:\\Software\\Nimbus' -Name 'installed'[\s\S]{0,120}Write-Warning "An older Nimbus MSI is still registered/,
  );
});

function extractFunction(name: string): string {
  const start = src.indexOf(`function ${name} {`);
  if (start === -1) throw new Error(`${name} not found in install.ps1`);
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`${name}: unbalanced braces`);
}

test.skipIf(skip)("Test-StaleMsiChannel is true only for msi", async () => {
  const script = `${extractFunction("Test-StaleMsiChannel")}
@(
  (Test-StaleMsiChannel 'msi'),
  (Test-StaleMsiChannel 'MSI'),
  (Test-StaleMsiChannel 'winget'),
  (Test-StaleMsiChannel 'scoop'),
  (Test-StaleMsiChannel ''),
  (Test-StaleMsiChannel $null)
) | ConvertTo-Json -Compress`;
  const proc = Bun.spawn([pwsh ?? "pwsh", "-NoProfile", "-Command", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(exitCode).toBe(0);
  expect(JSON.parse(stdout.trim())).toEqual([true, true, false, false, false, false]);
});

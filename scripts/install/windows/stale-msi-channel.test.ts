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

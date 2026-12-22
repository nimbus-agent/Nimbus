import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pwsh = Bun.which("pwsh");
export const skip = !pwsh;

// Every test in this file spawns `pwsh` at least twice (createZip and/or
// runInstallPs1, plus cleanupUserPathContaining in every `finally`) — pwsh
// cold start on the Linux `pr-quality` runner is slow enough to blow past
// bun's 5000ms default test timeout even though nothing is actually hung
// (two tests timed out there while passing locally in a faster container).
// Give every pwsh-driven test real headroom instead of trimming it back.
export const PWSH_TEST_TIMEOUT_MS = 60_000;

export const ASSET_NAME = "nimbus-headless-windows-x64.zip";
export const INSTALL_PS1 = join("scripts", "install", "windows", "install.ps1");

/**
 * Builds a zip from a payload directory using PowerShell's own
 * Compress-Archive. Deliberately not a JS zip library: Compress-Archive is
 * the same tool a real release build never uses to CREATE the fixture (that
 * happens in release.yml), but ships with PowerShell 7+ on every OS pwsh
 * itself runs on, so this stays dependency-free and this whole file's
 * `skip` guard already covers "pwsh unavailable".
 */
export async function createZip(payloadDir: string, destZip: string): Promise<void> {
  const wildcard = join(payloadDir, "*");
  const script = `Compress-Archive -Path '${wildcard}' -DestinationPath '${destZip}' -Force`;
  const proc = Bun.spawn([pwsh ?? "pwsh", "-NoProfile", "-Command", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) throw new Error(`Compress-Archive failed (exit ${exitCode}): ${stderr}`);
}

/**
 * Runs install.ps1 as a child process. Deliberately async `Bun.spawn`, not
 * `Bun.spawnSync`: the fake release server in this file runs on this same
 * Bun process's event loop. `spawnSync` fully blocks that loop for as long
 * as the child runs — including while the child's `Invoke-WebRequest` is
 * waiting on a response from `Bun.serve` — which is a self-deadlock. This is
 * the exact trap `install-remote.test.ts` documents (and hit) for
 * `install.sh`'s equivalent `curl` call; it applies identically here.
 *
 * Uses the pwsh path RESOLVED AT MODULE LOAD (`pwsh` from `Bun.which`), never
 * the bare string "pwsh": `env` here is a fully custom environment (built by
 * `envWithoutGpg` for the gpg-absent test), and `Bun.spawn` resolves argv[0]
 * against the CHILD's PATH, not the parent's — confirmed by the Unix twin's
 * `pathWithoutGpg`, which has to symlink `sh` itself into its shim dir for
 * exactly this reason. Once gpg's directory is correctly excluded (the C1
 * fix above), that can be /usr/bin on Linux, which is also where `pwsh`
 * lives on Ubuntu — an unresolved "pwsh" would then fail to spawn at all.
 */
export async function runInstallPs1(args: string[], env: Record<string, string | undefined>) {
  const proc = Bun.spawn([pwsh ?? "pwsh", "-NoProfile", "-File", INSTALL_PS1, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

/**
 * install.ps1 writes the real HKCU\Environment `Path` (REG_EXPAND_SZ) whatever
 * LOCALAPPDATA a test passes; off Windows, or with no such key, there is nothing
 * to clean. A unique LOCALAPPDATA per test means this removes only ITS segment,
 * reading raw and writing REG_EXPAND_SZ: .NET's `SetEnvironmentVariable` would
 * expand every `%VAR%` entry for good.
 */
export async function cleanupUserPathContaining(fragment: string): Promise<void> {
  if (process.platform !== "win32") return;
  const script = `
    $ErrorActionPreference = 'Stop'
    $k = 'HKCU:\\Environment'
    if (-not (Test-Path -LiteralPath $k)) { return }
    $p = [string](Get-Item -LiteralPath $k).GetValue('Path', $null, 'DoNotExpandEnvironmentNames')
    if ($p) {
      $clean = ($p -split ';' | Where-Object { $_ -notlike '*${fragment}*' }) -join ';'
      if ($clean -ne $p) { Set-ItemProperty -LiteralPath $k -Name Path -Value $clean -Type ExpandString }
    }
  `;
  const proc = Bun.spawn([pwsh ?? "pwsh", "-NoProfile", "-Command", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  // This is the one helper in this file that mutates the REAL, machine-wide
  // HKCU\Environment PATH on a Windows dev box — a silently-swallowed
  // failure here leaves a test-fixture segment behind in a real user's
  // shell PATH forever. Fail loudly instead.
  if (exitCode !== 0) {
    throw new Error(`cleanupUserPathContaining failed (exit ${exitCode}): ${stderr}`);
  }
}

/**
 * A release payload shaped like the real one: the two binaries plus the sandbox helper.
 *
 * The helper is REQUIRED by install.ps1, not optional like `vec0.dll` — win32.ts resolves it
 * beside the gateway and refuses to spawn any connector without it (fail-closed, I15), so an
 * install that silently produced a Nimbus missing it would produce one that cannot run a single
 * connector. Every fixture here must therefore carry it, or these tests assert the abort path
 * rather than the install path.
 */
export async function makePayload(content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "nimbus-ps1-payload-"));
  await writeFile(join(dir, "nimbus.exe"), content);
  await writeFile(join(dir, "nimbus-gateway.exe"), content);
  await writeFile(join(dir, "nimbus-sandbox-helper.exe"), content);
  return dir;
}

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pwsh = Bun.which("pwsh");
export const skip = !pwsh;

// Every test here spawns `pwsh` once or twice (createZip, runInstallPs1) — pwsh
// cold start on the Linux `pr-quality` runner is slow enough to blow past
// bun's 5000ms default test timeout even though nothing is actually hung
// (two tests timed out there while passing locally in a faster container).
// Give every pwsh-driven test real headroom instead of trimming it back.
export const PWSH_TEST_TIMEOUT_MS = 60_000;

export const ASSET_NAME = "nimbus-headless-windows-x64.zip";
const INSTALL_PS1 = join("scripts", "install", "windows", "install.ps1");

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

const quoted = (value: string): string => `'${value.replaceAll("'", "''")}'`;

const DESKTOP_APP_KEY = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Nimbus";

/**
 * PowerShell that runs install.ps1 with `HKCU:` standing for a new key of its own, removed at the
 * end. The script edits the user PATH and refuses to run beside the desktop app, and both live under
 * HKCU: on the real one, a test would change the PATH of whoever runs it, and fail if they use the app.
 */
function inPrivateHkcu(args: string[], desktopApp: boolean, pathFile: string): string {
  const hive = `Registry::HKEY_CURRENT_USER\\Software\\NimbusTest-${crypto.randomUUID()}`;
  const app = quoted(`${hive}\\${DESKTOP_APP_KEY}`);
  const call = args.map((arg) => (/^-\w+$/.test(arg) ? arg : quoted(arg))).join(" ");
  return `
    $ErrorActionPreference = 'Stop'
    try {
      $null = New-Item -Path ${quoted(`${hive}\\Environment`)} -Force
      ${desktopApp ? `$null = New-Item -Path ${app} -Force; Set-ItemProperty -LiteralPath ${app} -Name UninstallString -Value 'uninstall.exe'` : ""}
      Remove-PSDrive -Name HKCU -Force
      $null = New-PSDrive -Name HKCU -PSProvider Registry -Root ${quoted(hive)} -Scope Global
      . ${quoted(INSTALL_PS1)} ${call}
    } finally {
      [IO.File]::WriteAllText(
        ${quoted(pathFile)},
        (Get-Item -LiteralPath ${quoted(`${hive}\\Environment`)}).GetValue('Path', '', 'DoNotExpandEnvironmentNames')
      )
      Remove-Item -LiteralPath ${quoted(hive)} -Recurse -Force
    }
  `;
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
 *
 * `userPath` is the user PATH the script left in its own HKCU, empty off Windows (no registry).
 */
export async function runInstallPs1(
  args: string[],
  env: Record<string, string | undefined>,
  { shell = pwsh ?? "pwsh", desktopApp = false } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "nimbus-ps1-hkcu-"));
  const pathFile = join(dir, "user-path.txt");
  await writeFile(pathFile, "");
  try {
    const run =
      process.platform === "win32"
        ? ["-ExecutionPolicy", "Bypass", "-Command", inPrivateHkcu(args, desktopApp, pathFile)]
        : ["-File", INSTALL_PS1, ...args];
    const proc = Bun.spawn([shell, "-NoProfile", ...run], { env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode, userPath: await readFile(pathFile, "utf8") };
  } finally {
    await rm(dir, { recursive: true, force: true });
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

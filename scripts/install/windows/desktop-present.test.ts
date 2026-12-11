import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

setDefaultTimeout(30_000);

const isWindows = process.platform === "win32";
// Under Windows PS 5.1 the module path must be pinned (the 7.x one leaks in from the parent).
const pwsh = isWindows ? Bun.which("powershell") : Bun.which("pwsh");
const skip = !pwsh || !isWindows; // the registry cases only mean something on Windows

const INSTALL_PS1 = join(import.meta.dir, "install.ps1");
const NIMBUS_WXS = join(import.meta.dir, "..", "..", "windows", "nimbus.wxs");
const src = readFileSync(INSTALL_PS1, "utf8");
const wxs = readFileSync(NIMBUS_WXS, "utf8");

const MESSAGE =
  "The Nimbus desktop app is installed and already includes the nimbus CLI. Uninstall the desktop app first if you want a CLI-only install.";
const ARP_KEY = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Nimbus";

test("install.ps1 refuses to install over the desktop app, before it stops or swaps anything", () => {
  expect(src).toContain("function Test-NimbusDesktopInstalled");
  expect(src).toContain(MESSAGE);
  const check = src.indexOf("if (Test-NimbusDesktopInstalled)");
  expect(check).toBeGreaterThan(-1);
  expect(check).toBeLessThan(src.indexOf("New-Item -ItemType Directory -Path $InstallDir"));
  expect(check).toBeLessThan(src.indexOf("$stopResult = Stop-NimbusForInstall"));
  expect(check).toBeLessThan(src.indexOf("Install-NimbusFilesAtomic -InstallDir"));
  // Every path refuses first: dry runs, the prompt and the download included.
  expect(check).toBeLessThan(src.indexOf("if ($DryRun -and $NeedFetch)"));
  expect(check).toBeLessThan(src.indexOf('Read-Host "Continue?'));
  expect(check).toBeLessThan(src.indexOf("Get-NimbusRelease -Version $FromRelease"));
  expect(check).toBeGreaterThan(src.indexOf("$NeedFetch = "));
  expect(src).toMatch(/if \(Test-NimbusDesktopInstalled\) \{\s*throw "/);
});

test("nimbus.wxs refuses to install over the desktop app", () => {
  expect(wxs).toContain('<Property Id="NIMBUSDESKTOP">');
  expect(wxs).toContain('Id="NimbusDesktopArp"');
  expect(wxs).toContain('Bitness="always64"');
  expect(wxs).toContain('Root="HKCU"');
  expect(wxs).toContain(`Key="${ARP_KEY}"`);
  expect(wxs).toContain('Name="UninstallString"');
  expect(wxs).toContain(
    `<Launch Condition="Installed OR NOT NIMBUSDESKTOP" Message="${MESSAGE}" />`,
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

test("Test-NimbusDesktopInstalled asks what the MSI's RegistrySearch asks: a non-empty UninstallString", () => {
  const fn = extractFunction("Test-NimbusDesktopInstalled");
  expect(fn).toMatch(/\[string\]\$ValueName = 'UninstallString'/);
  expect(fn).toContain(".GetValue($ValueName, $null)");
  expect(fn).toContain("[string]::IsNullOrEmpty(");
});

// Read-only probes of the real HKCU, an accepted exception: creating test keys would be worse.
test.skipIf(skip)("Test-NimbusDesktopInstalled reads the key without creating it", async () => {
  const absent = `HKCU:\\Software\\NimbusTest-${crypto.randomUUID()}-absent`;
  // MenuShowDelay is a default per-user value ("400"); the GUID-named value never exists, and
  // HKCU:\Software exists with no UninstallString.
  const script = `${extractFunction("Test-NimbusDesktopInstalled")}
@(
  (Test-NimbusDesktopInstalled '${absent}'),
  (Test-NimbusDesktopInstalled 'HKCU:\\Control Panel\\Desktop' 'MenuShowDelay'),
  (Test-NimbusDesktopInstalled 'HKCU:\\Control Panel\\Desktop' 'NimbusTest-${crypto.randomUUID()}'),
  (Test-NimbusDesktopInstalled 'HKCU:\\Software'),
  (Test-Path '${absent}')
) | ConvertTo-Json -Compress`;
  const proc = Bun.spawn([pwsh ?? "powershell", "-NoProfile", "-Command", script], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PSModulePath: `${process.env["SystemRoot"] ?? "C:\\Windows"}\\system32\\WindowsPowerShell\\v1.0\\Modules`,
    },
  });
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(exitCode).toBe(0);
  expect(JSON.parse(stdout.trim())).toEqual([false, true, false, false, false]);
});

// Tauri names the desktop's per-user uninstall key after productName. The MSI's launch condition,
// install.ps1, the installer's GUI downgrade check and the smoke all read that key by name, so a
// rename would silently turn all three refusals off.
test("the desktop's uninstall key is named after tauri.conf.json's productName", () => {
  const confPath = join(import.meta.dir, "..", "..", "..", "packages", "ui", "src-tauri");
  const conf: unknown = JSON.parse(readFileSync(join(confPath, "tauri.conf.json"), "utf8"));
  const productName =
    typeof conf === "object" && conf !== null && "productName" in conf
      ? conf.productName
      : undefined;
  expect(productName).toBe("Nimbus");
  expect(ARP_KEY.split("\\").at(-1)).toBe(String(productName));
  expect(src).toContain(`'HKCU:\\${ARP_KEY}'`);
  const hooks = readFileSync(join(confPath, "nsis", "installer-hooks.nsh"), "utf8");
  expect(hooks).toContain(`ReadRegStr $1 HKCU "${ARP_KEY}" "DisplayVersion"`);
  const smoke = readFileSync(
    join(import.meta.dir, "..", "..", "desktop", "windows-upgrade-smoke.ps1"),
    "utf8",
  );
  expect(smoke).toContain(`$arpKey = 'HKCU:\\${ARP_KEY}'`);
});

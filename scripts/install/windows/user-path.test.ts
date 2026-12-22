import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * install.ps1 and uninstall.ps1 edit the user PATH the way the desktop installer's helper does:
 * read HKCU\Environment's Path RAW (`%VAR%` entries unexpanded), add or remove only our entry,
 * and write REG_EXPAND_SZ only on a change. `[Environment]::SetEnvironmentVariable('PATH', …,
 * 'User')` read the EXPANDED value and wrote it back as REG_SZ, expanding every `%VAR%` entry
 * the user had, for good.
 *
 * Both scripts are fetched alone (`irm | iex`) and cannot dot-source the helper, so they carry
 * copies; this file holds the copies identical. The behaviour tests run the copies in Windows
 * PowerShell 5.1 against a temp key under HKCU:\Software, never HKCU\Environment.
 */

setDefaultTimeout(30_000);

const REPO = join(import.meta.dir, "..", "..", "..");
const NSIS = join(REPO, "packages", "ui", "src-tauri", "nsis");
const read = (p: string): string => readFileSync(p, "utf8").replaceAll("\r\n", "\n");
const installSrc = read(join(import.meta.dir, "install.ps1"));
const uninstallSrc = read(join(import.meta.dir, "uninstall.ps1"));
const helperLibSrc = read(join(NSIS, "nimbus-install-helper-lib.ps1"));
const helperSrc = read(join(NSIS, "nimbus-install-helper.ps1"));

function extractFunction(src: string, name: string, file: string): string {
  const start = src.indexOf(`function ${name} {`);
  if (start === -1) throw new Error(`${name} not found in ${file}`);
  if (src.indexOf(`function ${name} {`, start + 1) !== -1) {
    throw new Error(`${name} is defined twice in ${file}`);
  }
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`${name}: unbalanced braces in ${file}`);
}

describe("the user PATH functions are copies of the desktop helper's", () => {
  const fromLib = ["Test-PathSegmentEqual", "Add-PathEntry", "Remove-PathEntry"];
  const scripts: [string, string, string[]][] = [
    ["install.ps1", installSrc, fromLib],
    ["uninstall.ps1", uninstallSrc, ["Test-PathSegmentEqual", "Remove-PathEntry"]],
  ];

  for (const [file, src, names] of scripts) {
    for (const name of names) {
      test(`${file} ${name} is identical to nimbus-install-helper-lib.ps1's`, () => {
        expect(extractFunction(src, name, file)).toBe(
          extractFunction(helperLibSrc, name, "nimbus-install-helper-lib.ps1"),
        );
      });
    }
    test(`${file} Get-UserPathRaw is identical to nimbus-install-helper.ps1's`, () => {
      expect(extractFunction(src, "Get-UserPathRaw", file)).toBe(
        extractFunction(helperSrc, "Get-UserPathRaw", "nimbus-install-helper.ps1"),
      );
    });
  }

  // The helper's own Set-UserPath logs to its install log; the two scripts share one version.
  for (const name of ["Set-UserPath", "Send-NimbusEnvironmentChange"]) {
    test(`install.ps1 and uninstall.ps1 share one ${name}`, () => {
      expect(extractFunction(uninstallSrc, name, "uninstall.ps1")).toBe(
        extractFunction(installSrc, name, "install.ps1"),
      );
    });
  }

  test("Set-UserPath writes REG_EXPAND_SZ, only on a change, then broadcasts", () => {
    const fn = extractFunction(installSrc, "Set-UserPath", "install.ps1");
    expect(fn).toContain("if (-not $Edit.Changed) { return }");
    expect(fn).toContain(
      "Set-ItemProperty -LiteralPath $KeyPath -Name Path -Value $Edit.Path -Type ExpandString",
    );
    expect(fn).toContain("Send-NimbusEnvironmentChange");
  });
});

// The install-remote-windows tests write the REAL user PATH, so they are not run here; the cleanup in
// their shared helper is held by its text: raw read, REG_EXPAND_SZ write, and a quiet return when the key is absent.
test("install-remote-windows.test-helpers.ts cleans the PATH raw and only when HKCU\\Environment exists", () => {
  const src = read(join(import.meta.dir, "..", "install-remote-windows.test-helpers.ts"));
  const fn = /async function cleanupUserPathContaining[\s\S]*?\n\}/.exec(src)?.[0] ?? "";
  const keyLine = fn.indexOf("$k = 'HKCU:\\\\Environment'");
  const guard = fn.indexOf("if (-not (Test-Path -LiteralPath $k)) { return }");
  const readLine = fn.indexOf("GetValue('Path', $null, 'DoNotExpandEnvironmentNames')");
  expect(keyLine).toBeGreaterThan(-1);
  expect(guard).toBeGreaterThan(keyLine);
  expect(readLine).toBeGreaterThan(guard);
  expect(fn).toContain("-Type ExpandString");
  expect(fn).not.toMatch(/SetEnvironmentVariable\(\s*["']PATH["']/i);
});

describe("no script writes the user PATH through the expanding .NET API", () => {
  for (const [file, src] of [
    ["install.ps1", installSrc],
    ["uninstall.ps1", uninstallSrc],
  ] as const) {
    test(`${file} neither reads nor writes PATH with [Environment]`, () => {
      expect(src).not.toMatch(/SetEnvironmentVariable\(\s*["']PATH["']/i);
      expect(src).not.toMatch(/GetEnvironmentVariable\(\s*["']PATH["']/i);
    });
    test(`${file} edits HKCU\\Environment through Set-UserPath`, () => {
      expect(src).toMatch(/Set-UserPath -KeyPath \$UserEnvKey -Edit \((Add|Remove)-PathEntry/);
      expect(src).toContain("$UserEnvKey = 'HKCU:\\Environment'");
    });
  }
});

const powershell = process.platform === "win32" ? Bun.which("powershell.exe") : null;

describe.skipIf(!powershell)(
  "the copies against a temp registry key (Windows PowerShell 5.1)",
  () => {
    const scratch = mkdtempSync(join(tmpdir(), "nimbus-user-path-test-"));
    const key = `HKCU:\\Software\\NimbusTest-${crypto.randomUUID()}`;
    afterAll(async () => {
      await runPs(
        `if (Test-Path -LiteralPath '${key}') { Remove-Item -LiteralPath '${key}' -Recurse -Force }`,
      );
      rmSync(scratch, { recursive: true, force: true });
    });

    let seq = 0;
    async function runPs(body: string): Promise<unknown> {
      const file = join(scratch, `t${++seq}.ps1`);
      writeFileSync(file, `$ErrorActionPreference = 'Stop'\n${body}\n`, "utf8");
      const systemRoot = process.env["SystemRoot"] ?? "C:\\Windows";
      const proc = Bun.spawn(
        [
          powershell ?? "powershell",
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          file,
        ],
        {
          env: {
            ...process.env,
            PSModulePath: join(systemRoot, "system32", "WindowsPowerShell", "v1.0", "Modules"),
            NIMBUS_USER_PATH_TEST_ROOT: "C:\\TestRoot",
          },
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
        },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code !== 0) throw new Error(`PowerShell exited ${code}: ${stderr}${stdout}`);
      const last = stdout.trim().split(/\r?\n/).at(-1) ?? "";
      return last === "" ? null : JSON.parse(last);
    }

    /** The script's functions, with the broadcast replaced by a counter. */
    function functionsOf(src: string, file: string, names: string[]): string {
      return `${names.map((n) => extractFunction(src, n, file)).join("\n")}
$script:broadcasts = 0
function Send-NimbusEnvironmentChange { $script:broadcasts++ }
function Get-Kind { (Get-Item -LiteralPath '${key}').GetValueKind('Path').ToString() }`;
    }

    test("install.ps1: add keeps %VAR% entries, writes REG_EXPAND_SZ, and is idempotent", async () => {
      const fns = functionsOf(installSrc, "install.ps1", [
        "Test-PathSegmentEqual",
        "Add-PathEntry",
        "Get-UserPathRaw",
        "Set-UserPath",
      ]);
      const out = await runPs(`${fns}
New-Item -Path '${key}' -Force | Out-Null
New-ItemProperty -LiteralPath '${key}' -Name Path -Value '%NIMBUS_USER_PATH_TEST_ROOT%\\tools;C:\\A' -PropertyType String | Out-Null
$before = Get-Kind
Set-UserPath -KeyPath '${key}' -Edit (Add-PathEntry (Get-UserPathRaw -KeyPath '${key}') 'C:\\Nimbus\\bin')
$first = @((Get-UserPathRaw -KeyPath '${key}'), (Get-Kind), $script:broadcasts)
Set-UserPath -KeyPath '${key}' -Edit (Add-PathEntry (Get-UserPathRaw -KeyPath '${key}') 'c:\\nimbus\\BIN\\')
$second = @((Get-UserPathRaw -KeyPath '${key}'), $script:broadcasts)
ConvertTo-Json -Compress -InputObject @($before, $first, $second)`);
      expect(out).toEqual([
        "String",
        ["%NIMBUS_USER_PATH_TEST_ROOT%\\tools;C:\\A;C:\\Nimbus\\bin", "ExpandString", 1],
        ["%NIMBUS_USER_PATH_TEST_ROOT%\\tools;C:\\A;C:\\Nimbus\\bin", 1],
      ]);
    });

    test("uninstall.ps1: remove drops only our entry and keeps %VAR% entries raw", async () => {
      const fns = functionsOf(uninstallSrc, "uninstall.ps1", [
        "Test-PathSegmentEqual",
        "Remove-PathEntry",
        "Get-UserPathRaw",
        "Set-UserPath",
      ]);
      const out = await runPs(`${fns}
New-Item -Path '${key}' -Force | Out-Null
New-ItemProperty -LiteralPath '${key}' -Name Path -Value '%NIMBUS_USER_PATH_TEST_ROOT%\\tools;C:\\Nimbus\\bin\\;C:\\A' -PropertyType ExpandString -Force | Out-Null
Set-UserPath -KeyPath '${key}' -Edit (Remove-PathEntry (Get-UserPathRaw -KeyPath '${key}') 'C:\\Nimbus\\bin')
$first = @((Get-UserPathRaw -KeyPath '${key}'), (Get-Kind), $script:broadcasts)
Set-UserPath -KeyPath '${key}' -Edit (Remove-PathEntry (Get-UserPathRaw -KeyPath '${key}') 'C:\\Nimbus\\bin')
ConvertTo-Json -Compress -InputObject @($first, $script:broadcasts)`);
      expect(out).toEqual([["%NIMBUS_USER_PATH_TEST_ROOT%\\tools;C:\\A", "ExpandString", 1], 1]);
    });

    test("Get-UserPathRaw of a missing key is empty, and the key is not created", async () => {
      const absent = `${key}-absent`;
      const out = await runPs(`${extractFunction(installSrc, "Get-UserPathRaw", "install.ps1")}
ConvertTo-Json -Compress -InputObject @((Get-UserPathRaw -KeyPath '${absent}'), (Test-Path -LiteralPath '${absent}'))`);
      expect(out).toEqual(["", false]);
    });
  },
);

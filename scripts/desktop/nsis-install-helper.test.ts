import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The Windows desktop installer's helper (Phase 9 slice 3b),
 * `packages/ui/src-tauri/nsis/nimbus-install-helper.ps1`. These tests run only its pure functions,
 * or functions given temp-dir paths, extracted by name: nothing here reads or writes the real user
 * PATH, the registry, MSI products or processes, and the helper's phases never run.
 */

setDefaultTimeout(30_000);

const HELPER = join(
  import.meta.dir,
  "..",
  "..",
  "packages",
  "ui",
  "src-tauri",
  "nsis",
  "nimbus-install-helper.ps1",
);
const src = existsSync(HELPER) ? readFileSync(HELPER, "utf8") : "";

const isWindows = process.platform === "win32";
// Windows PowerShell 5.1 is what the installer runs; elsewhere pwsh if present.
const psHost = isWindows ? Bun.which("powershell.exe") : Bun.which("pwsh");
const skip = !psHost;

const scratch = mkdtempSync(join(tmpdir(), "nimbus-install-helper-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
let scriptSeq = 0;

function extractFunction(name: string): string {
  const start = src.indexOf(`function ${name} {`);
  if (start === -1) throw new Error(`${name} not found in nimbus-install-helper.ps1`);
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`${name}: unbalanced braces`);
}

function psEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  if (isWindows) {
    // Point 5.1 at its own module root; an inherited pwsh PSModulePath shadows its modules.
    const systemRoot = process.env["SystemRoot"];
    if (!systemRoot) throw new Error("SystemRoot is unset; cannot locate Windows PowerShell 5.1");
    env["PSModulePath"] = join(systemRoot, "system32", "WindowsPowerShell", "v1.0", "Modules");
  }
  return env;
}

/** Runs `body` after the named functions; returns the parsed JSON on stdout's last line. */
async function runPs(functions: string[], body: string): Promise<unknown> {
  const file = join(scratch, `t${++scriptSeq}.ps1`);
  const script = `$ErrorActionPreference = 'Stop'\n${functions.map(extractFunction).join("\n")}\n${body}\n`;
  writeFileSync(file, script, "utf8");
  const proc = Bun.spawn(
    [
      psHost ?? "pwsh",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      file,
    ],
    { env: psEnv(), stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) throw new Error(`PowerShell exited ${exitCode}: ${stderr}${stdout}`);
  const lines = stdout.trim().split(/\r?\n/);
  return JSON.parse(lines[lines.length - 1] ?? "null");
}

/** A PowerShell single-quoted literal. */
function q(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

const VERSION_FNS = ["Test-NimbusSemver", "Compare-NimbusVersion"];
const PLAN_FNS = [...VERSION_FNS, "Get-NimbusPreInstallPlan"];

describe.skipIf(skip)("nimbus-install-helper.ps1 pure functions", () => {
  test("Compare-NimbusVersion orders semver", async () => {
    const out = await runPs(
      VERSION_FNS,
      `$r = @(
  (Compare-NimbusVersion '12.3.0' '12.3.0'),
  (Compare-NimbusVersion '12.3.0' '12.10.0'),
  (Compare-NimbusVersion '13.0.0' '12.99.99'),
  (Compare-NimbusVersion '12.3.0' '12.3.0-rc.1'),
  (Compare-NimbusVersion '12.3.0-rc.1' '12.3.0-rc.2'),
  (Compare-NimbusVersion '12.3.0-rc.1' '12.3.0-rc.1')
)
$threw = $false
try { Compare-NimbusVersion 'banana' '12.3.0' | Out-Null } catch { $threw = $true }
ConvertTo-Json -Compress -InputObject @{ r = $r; threw = $threw }`,
    );
    expect(out).toEqual({ r: [0, -1, 1, 1, -1, 0], threw: true });
  });

  test("ConvertTo-NimbusVersion takes the last line", async () => {
    const out = await runPs(
      ["Test-NimbusSemver", "ConvertTo-NimbusVersion"],
      `ConvertTo-Json -Compress -InputObject @{
  a = (ConvertTo-NimbusVersion "Nimbus\`n12.3.0\`n")
  b = (ConvertTo-NimbusVersion "Nimbus\`r\`n12.3.0-rc.1\`r\`n\`r\`n")
  c = (ConvertTo-NimbusVersion 'oops')
  d = (ConvertTo-NimbusVersion '')
  e = (ConvertTo-NimbusVersion $null)
}`,
    );
    expect(out).toEqual({ a: "12.3.0", b: "12.3.0-rc.1", c: null, d: null, e: null });
  });

  test("Add-PathEntry is idempotent and case/trailing-slash insensitive", async () => {
    const ours = "C:\\Users\\u\\AppData\\Local\\Programs\\Nimbus\\";
    const out = await runPs(
      ["Add-PathEntry"],
      `ConvertTo-Json -Compress -InputObject @{
  same = (Add-PathEntry ${q(`C:\\A;;${ours};`)} ${q("c:\\users\\u\\appdata\\local\\programs\\nimbus")})
  added = (Add-PathEntry ${q("C:\\A;C:\\B")} ${q("C:\\New")})
  fromEmpty = (Add-PathEntry '' ${q("C:\\New")})
  fromNull = (Add-PathEntry $null ${q("C:\\New")})
}`,
    );
    expect(out).toEqual({
      same: `C:\\A;${ours}`,
      added: "C:\\A;C:\\B;C:\\New",
      fromEmpty: "C:\\New",
      fromNull: "C:\\New",
    });
  });

  test("Remove-PathEntry removes only the equal entries", async () => {
    const out = await runPs(
      ["Remove-PathEntry"],
      `ConvertTo-Json -Compress -InputObject @{
  a = (Remove-PathEntry ${q("C:\\A;C:\\X\\bin;C:\\B;c:\\x\\BIN\\")} ${q("C:\\X\\bin")})
  b = (Remove-PathEntry ${q("C:\\A;C:\\X\\binary;;C:\\X")} ${q("C:\\X\\bin")})
  c = (Remove-PathEntry ${q("C:\\X\\bin")} ${q("C:\\X\\bin\\")})
}`,
    );
    expect(out).toEqual({
      a: "C:\\A;C:\\B",
      b: "C:\\A;C:\\X\\binary;C:\\X",
      c: "",
    });
  });

  async function plan(state: string): Promise<string> {
    const out = await runPs(
      PLAN_FNS,
      `$s = @{ ${state} }
ConvertTo-Json -Compress -InputObject (@(Get-NimbusPreInstallPlan -State $s) -join ',')`,
    );
    return String(out);
  }
  const none =
    "MsiProductCode = $null; MsiVersion = $null; ScriptBinFiles = @(); ScriptVersion = $null";
  const msiOld = "MsiProductCode = '{11111111-2222-3333-4444-555555555555}'; MsiVersion = '6.0.1'";
  const scriptFiles = "ScriptBinFiles = @('nimbus.exe', 'nimbus-gateway.exe')";

  test("plan: nothing installed", async () => {
    expect(await plan(`${none}; InstallerVersion = '12.3.0'`)).toBe(
      "StopNimbus,ClearStaleChannel,RemoveBinPathEntry",
    );
  });

  test("plan: MSI older", async () => {
    expect(
      await plan(
        `${msiOld}; ScriptBinFiles = @(); ScriptVersion = $null; InstallerVersion = '12.3.0'`,
      ),
    ).toBe("StopNimbus,UninstallMsi,ClearStaleChannel,RemoveBinPathEntry");
  });

  test("plan: both MSI 6.0.1 and script 11.22.0, installer 12.3.0", async () => {
    expect(
      await plan(
        `${msiOld}; ${scriptFiles}; ScriptVersion = '11.22.0'; InstallerVersion = '12.3.0'`,
      ),
    ).toBe("StopNimbus,UninstallMsi,RemoveScriptFiles,ClearStaleChannel,RemoveBinPathEntry");
  });

  test("plan: script newer (13.0.0) than installer 12.3.0", async () => {
    expect(
      await plan(
        `MsiProductCode = $null; MsiVersion = $null; ${scriptFiles}; ScriptVersion = '13.0.0'; InstallerVersion = '12.3.0'`,
      ),
    ).toBe("Refuse:13.0.0");
  });

  test("plan: MSI 12.3.0 and script 13.1.0", async () => {
    expect(
      await plan(
        `MsiProductCode = '{11111111-2222-3333-4444-555555555555}'; MsiVersion = '12.3.0'; ${scriptFiles}; ScriptVersion = '13.1.0'; InstallerVersion = '12.3.0'`,
      ),
    ).toBe("Refuse:13.1.0");
  });

  test("plan: MSI newer than installer refuses with the MSI version", async () => {
    expect(
      await plan(
        `MsiProductCode = '{11111111-2222-3333-4444-555555555555}'; MsiVersion = '12.4.0'; ScriptBinFiles = @(); ScriptVersion = $null; InstallerVersion = '12.3.0'`,
      ),
    ).toBe("Refuse:12.4.0");
  });

  test("plan: script version unknown", async () => {
    expect(
      await plan(
        `MsiProductCode = $null; MsiVersion = $null; ${scriptFiles}; ScriptVersion = $null; InstallerVersion = '12.3.0'`,
      ),
    ).toBe("StopNimbus,RemoveScriptFiles,ClearStaleChannel,RemoveBinPathEntry");
  });

  test("test version override is honoured only on GitHub Actions", async () => {
    const out = await runPs(
      ["Test-NimbusSemver", "Get-NimbusTestVersionOverride"],
      `ConvertTo-Json -Compress -InputObject @{
  a = (Get-NimbusTestVersionOverride 'true' '99.0.0')
  b = (Get-NimbusTestVersionOverride '' '99.0.0')
  c = (Get-NimbusTestVersionOverride 'false' '99.0.0')
  d = (Get-NimbusTestVersionOverride 'true' 'junk')
  e = (Get-NimbusTestVersionOverride $null $null)
}`,
    );
    expect(out).toEqual({ a: "99.0.0", b: null, c: null, d: null, e: null });
  });
});

describe.skipIf(skip)("nimbus-install-helper.ps1 whole file", () => {
  // Parses (never runs) the whole helper, so a syntax error outside the extracted functions,
  // which only an installer would otherwise reach, fails here.
  test("the helper parses without errors", async () => {
    const out = await runPs(
      [],
      `$tokens = $null; $errors = $null
[System.Management.Automation.Language.Parser]::ParseFile(${q(HELPER)}, [ref]$tokens, [ref]$errors) | Out-Null
ConvertTo-Json -Compress -InputObject (@($errors | ForEach-Object { $_.Message }) -join ' | ')`,
    );
    expect(out).toBe("");
  });
});

describe.skipIf(skip)("nimbus-install-helper.ps1 actions on temp dirs", () => {
  const REMOVE_FNS = ["Write-NimbusLog", "Get-NimbusScriptFileNames", "Remove-ScriptFiles"];
  const NIMBUS_FILES = [
    "nimbus.exe",
    "nimbus-gateway.exe",
    "nimbus-sandbox-helper.exe",
    "vec0.dll",
  ];

  test("Remove-ScriptFiles deletes only Nimbus files in the given bin dir", async () => {
    const bin = join(scratch, "mixed", "bin");
    mkdirSync(bin, { recursive: true });
    for (const f of [...NIMBUS_FILES, "nimbus.exe.old", "nimbus-gateway.exe.new", "notes.txt"]) {
      writeFileSync(join(bin, f), "x");
    }
    await runPs(REMOVE_FNS, `Remove-ScriptFiles -BinDir ${q(bin)}\n'null'`);
    expect(existsSync(bin)).toBe(true);
    expect(readdirSync(bin)).toEqual(["notes.txt"]);
  });

  test("Remove-ScriptFiles removes the bin dir when only Nimbus files were in it", async () => {
    const bin = join(scratch, "only", "bin");
    mkdirSync(bin, { recursive: true });
    for (const f of [...NIMBUS_FILES, "vec0.dll.old"]) writeFileSync(join(bin, f), "x");
    await runPs(REMOVE_FNS, `Remove-ScriptFiles -BinDir ${q(bin)}\n'null'`);
    expect(existsSync(bin)).toBe(false);
    expect(existsSync(join(scratch, "only"))).toBe(true);
  });

  test("Remove-ScriptFiles on a missing bin dir does nothing", async () => {
    await runPs(
      REMOVE_FNS,
      `Remove-ScriptFiles -BinDir ${q(join(scratch, "absent", "bin"))}\n'null'`,
    );
    expect(existsSync(join(scratch, "absent"))).toBe(false);
  });

  test("Get-NimbusScriptFiles lists the Nimbus files present", async () => {
    const bin = join(scratch, "probe", "bin");
    mkdirSync(bin, { recursive: true });
    for (const f of ["nimbus.exe", "vec0.dll.new", "notes.txt"]) writeFileSync(join(bin, f), "x");
    const out = await runPs(
      ["Get-NimbusScriptFileNames", "Get-NimbusScriptFiles"],
      `ConvertTo-Json -Compress -InputObject @{
  present = (@(Get-NimbusScriptFiles -BinDir ${q(bin)}) -join ',')
  absent = (@(Get-NimbusScriptFiles -BinDir ${q(join(scratch, "nope"))}) -join ',')
}`,
    );
    expect(out).toEqual({ present: "nimbus.exe,vec0.dll.new", absent: "" });
  });
});

describe("nimbus-install-helper.ps1 source rules", () => {
  test("helper exists with the phase entry point", () => {
    expect(src).toMatch(
      /param\(\s*\[ValidateSet\("PreInstall",\s*"PostInstall",\s*"PreUninstall"\)\]\[string\]\$Phase,\s*\[string\]\$InstallerVersion,\s*\[string\]\$InstDir,\s*\[switch\]\$Update\s*\)/,
    );
    expect(src).toContain("if ($MyInvocation.InvocationName -ne '.')");
    expect(src).toContain("{7E9F3C2A-1B4D-4E6F-9A8C-2D5E1F0B3C7A}");
  });

  test("helper has no PS7-only syntax", () => {
    expect(src.length).toBeGreaterThan(0);
    const code = src
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*#.*$/, ""))
      .join("\n");
    expect(code).not.toContain("??");
    expect(code).not.toContain("?.");
    expect(code).not.toMatch(/\s\?\s[^:\n]*\s:\s/);
    expect(code).not.toMatch(/\[semver\]/i);
    expect(code).not.toMatch(/SemanticVersion/);
  });

  test("every native call is judged by exit code", () => {
    const lines = src.split(/\r?\n/);
    // Offset of line `n` in `src`, whatever its line endings.
    const lineStart = (n: number): number => {
      let at = 0;
      for (let k = 0; k < n; k++) at = src.indexOf("\n", at) + 1;
      return at;
    };
    const calls = lines.flatMap((line, i) => (/&\s+(msiexec\.exe|\$cli)\b/.test(line) ? [i] : []));
    expect(calls.length).toBeGreaterThanOrEqual(3); // msiexec, `<cli> stop`, `<cli> --version`
    for (const i of calls) {
      const before = lines.slice(Math.max(0, i - 5), i).join("\n");
      expect(before).toContain('$ErrorActionPreference = "Continue"');
      const after = lines.slice(i, i + 4).join("\n");
      expect(after).toContain("$LASTEXITCODE");
      // Lexically enclosing blocks: none is a `try {`.
      const offset = lineStart(i);
      const open: number[] = [];
      for (let k = 0; k < offset; k++) {
        if (src[k] === "{") open.push(k);
        else if (src[k] === "}") open.pop();
      }
      for (const k of open) expect(src.slice(Math.max(0, k - 12), k)).not.toMatch(/\btry\s*$/);
    }
  });
});

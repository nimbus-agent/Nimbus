import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  createPsRunner,
  helperLibSrc as libSrc,
  noPowerShell as skip,
  helperSrc as src,
} from "./nsis-install-helper-ps.ts";

/**
 * The Windows desktop installer's helper (Phase 9 slice 3b): versions, the PreInstall plan, the CI
 * override and source rules. PATH, stop and file actions are in nsis-install-helper-actions.test.ts.
 * Nothing here reads or writes the real user PATH, the registry, MSI products or processes.
 */

setDefaultTimeout(30_000);
const ps = createPsRunner();
afterAll(() => ps.dispose());

const VERSION_FNS = ["Test-NimbusSemver", "Compare-NimbusVersion"];
const PLAN_FNS = [...VERSION_FNS, "Get-NimbusPreInstallPlan"];
const REPO = join(import.meta.dir, "..", "..");

describe.skipIf(skip)("nimbus-install-helper.ps1 versions", () => {
  test("Compare-NimbusVersion orders semver", async () => {
    const out = await ps.run(
      VERSION_FNS,
      `$r = @(
  (Compare-NimbusVersion '12.3.0' '12.3.0'),
  (Compare-NimbusVersion '12.3.0' '12.10.0'),
  (Compare-NimbusVersion '13.0.0' '12.99.99'),
  (Compare-NimbusVersion '12.3.0' '12.3.0-rc.1'),
  (Compare-NimbusVersion '12.3.0-rc.1' '12.3.0-rc.2'),
  (Compare-NimbusVersion '12.3.0-rc.1' '12.3.0-rc.1'),
  (Compare-NimbusVersion '12.3.0-rc.1' '12.3.0-rc.1.1'),
  (Compare-NimbusVersion '12.3.0-beta' '12.3.0-1')
)
$threw = $false
try { Compare-NimbusVersion 'banana' '12.3.0' | Out-Null } catch { $threw = $true }
ConvertTo-Json -Compress -InputObject @{ r = $r; threw = $threw }`,
    );
    expect(out).toEqual({ r: [0, -1, 1, 1, -1, 0, -1, 1], threw: true });
  });

  test("ConvertTo-NimbusVersion takes the last line", async () => {
    const out = await ps.run(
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

  // `nimbus --version` prints `NIMBUS_VERSION` (packages/cli/src/version.ts: the root
  // package.json's version) with one console.log and returns (packages/cli/src/index.ts
  // dispatchCommand, VERSION_ALIASES); the banner is suppressed when piped or NIMBUS_QUIET=1.
  test("the CLI's --version output is what ConvertTo-NimbusVersion parses", async () => {
    const index = readFileSync(join(REPO, "packages", "cli", "src", "index.ts"), "utf8");
    expect(index).toMatch(
      /if \(VERSION_ALIASES\.has\(command\)\) \{\s*console\.log\(NIMBUS_VERSION\);\s*return;/,
    );
    expect(index).toContain('process.env["NIMBUS_QUIET"] === "1"');
    const pkg: unknown = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
    const version =
      typeof pkg === "object" && pkg !== null && "version" in pkg ? String(pkg.version) : "";
    const out = await ps.run(
      ["Test-NimbusSemver", "ConvertTo-NimbusVersion"],
      `ConvertTo-Json -Compress -InputObject (ConvertTo-NimbusVersion "${version}\`r\`n")`,
    );
    expect(out).toBe(version);
  });

  test("ConvertTo-NimbusMsiVersion keeps semver and trims a 4-part version", async () => {
    const out = await ps.run(
      ["Test-NimbusSemver", "ConvertTo-NimbusMsiVersion"],
      `ConvertTo-Json -Compress -InputObject @{
  semver = (ConvertTo-NimbusMsiVersion '12.3.0')
  four = (ConvertTo-NimbusMsiVersion '6.0.1.0')
  two = (ConvertTo-NimbusMsiVersion '6.0')
  junk = (ConvertTo-NimbusMsiVersion 'banana')
  empty = (ConvertTo-NimbusMsiVersion '')
}`,
    );
    expect(out).toEqual({ semver: "12.3.0", four: "6.0.1", two: null, junk: null, empty: null });
  });

  test("test version override is honoured only on GitHub Actions", async () => {
    const out = await ps.run(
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

  // The override only ever raises install.ps1's version, so it cannot hide a real newer install.
  test("test version override applies only when newer than the real headless version", async () => {
    const out = await ps.run(
      ["Test-NimbusSemver", "Compare-NimbusVersion", "Get-NimbusTestVersionOverride"],
      `ConvertTo-Json -Compress -InputObject @{
  unknown = (Get-NimbusTestVersionOverride 'true' '99.0.0' $null)
  older = (Get-NimbusTestVersionOverride 'true' '99.0.0' '12.3.0')
  same = (Get-NimbusTestVersionOverride 'true' '99.0.0' '99.0.0')
  newer = (Get-NimbusTestVersionOverride 'true' '99.0.0' '100.0.0')
  offCi = (Get-NimbusTestVersionOverride '' '99.0.0' '12.3.0')
}`,
    );
    expect(out).toEqual({
      unknown: "99.0.0",
      older: "99.0.0",
      same: null,
      newer: null,
      offCi: null,
    });
  });

  test("PreInstall passes the real install.ps1 version to the override", () => {
    expect(src).toMatch(
      /\$override = Get-NimbusTestVersionOverride \$env:GITHUB_ACTIONS \$env:NIMBUS_INSTALL_HELPER_TEST_HEADLESS_VERSION \$scriptVersion\r?\n/,
    );
  });
});

describe.skipIf(skip)("nimbus-install-helper.ps1 PreInstall plan", () => {
  async function plan(state: string): Promise<string> {
    const out = await ps.run(
      PLAN_FNS,
      `$s = @{ ${state} }
ConvertTo-Json -Compress -InputObject (@(Get-NimbusPreInstallPlan -State $s) -join ',')`,
    );
    return String(out);
  }
  const code = "MsiProductCode = '{11111111-2222-3333-4444-555555555555}'";
  const noMsi = "MsiProductCode = $null; MsiVersion = $null";
  const noScript = "ScriptBinFiles = @(); ScriptVersion = $null";
  const scriptFiles = "ScriptBinFiles = @('nimbus.exe', 'nimbus-gateway.exe')";
  const installer = "InstallerVersion = '12.3.0'";

  test("plan: nothing installed", async () => {
    expect(await plan(`${noMsi}; ${noScript}; ${installer}`)).toBe(
      "StopNimbus,ClearStaleChannel,RemoveBinPathEntry",
    );
  });

  test("plan: MSI older", async () => {
    expect(await plan(`${code}; MsiVersion = '6.0.1'; ${noScript}; ${installer}`)).toBe(
      "StopNimbus,UninstallMsi,ClearStaleChannel,RemoveBinPathEntry",
    );
  });

  test("plan: both MSI 6.0.1 and script 11.22.0, installer 12.3.0", async () => {
    expect(
      await plan(
        `${code}; MsiVersion = '6.0.1'; ${scriptFiles}; ScriptVersion = '11.22.0'; ${installer}`,
      ),
    ).toBe("StopNimbus,UninstallMsi,RemoveScriptFiles,ClearStaleChannel,RemoveBinPathEntry");
  });

  test("plan: script newer (13.0.0) than installer 12.3.0", async () => {
    expect(await plan(`${noMsi}; ${scriptFiles}; ScriptVersion = '13.0.0'; ${installer}`)).toBe(
      "Refuse:13.0.0",
    );
  });

  test("plan: MSI 12.3.0 and script 13.1.0", async () => {
    expect(
      await plan(
        `${code}; MsiVersion = '12.3.0'; ${scriptFiles}; ScriptVersion = '13.1.0'; ${installer}`,
      ),
    ).toBe("Refuse:13.1.0");
  });

  test("plan: MSI newer than installer refuses with the MSI version", async () => {
    expect(await plan(`${code}; MsiVersion = '12.4.0'; ${noScript}; ${installer}`)).toBe(
      "Refuse:12.4.0",
    );
  });

  test("plan: script version unknown", async () => {
    expect(await plan(`${noMsi}; ${scriptFiles}; ScriptVersion = $null; ${installer}`)).toBe(
      "StopNimbus,RemoveScriptFiles,ClearStaleChannel,RemoveBinPathEntry",
    );
  });
});

describe("nimbus-install-helper.ps1 source rules", () => {
  test("helper exists with the phase entry point", () => {
    expect(src).toMatch(
      /param\(\s*\[ValidateSet\("PreInstall",\s*"PostInstall",\s*"PreUninstall"\)\]\[string\]\$Phase,\s*\[string\]\$InstallerVersion,\s*\[string\]\$InstDir,\s*\[switch\]\$Update,\s*\[switch\]\$Rollback\s*\)/,
    );
    expect(src).toContain("if ($MyInvocation.InvocationName -ne '.')");
    expect(src).toContain("{7E9F3C2A-1B4D-4E6F-9A8C-2D5E1F0B3C7A}");
  });

  test("the user PATH is read unexpanded and written as REG_EXPAND_SZ, never through .NET", () => {
    expect(src).toContain(".GetValue('Path', $null, 'DoNotExpandEnvironmentNames')");
    expect(src).toContain("-Name Path -Value $Edit.Path -Type ExpandString");
    expect(src).not.toMatch(/(Get|Set)EnvironmentVariable\(\s*"Path"/i);
  });

  test("helper and lib have no PS7-only syntax", () => {
    for (const text of [src, libSrc]) {
      expect(text.length).toBeGreaterThan(0);
      const code = text
        .split(/\r?\n/)
        .map((line) => line.replace(/^\s*#.*$/, ""))
        .join("\n");
      expect(code).not.toContain("??");
      expect(code).not.toContain("?.");
      expect(code).not.toMatch(/\s\?\s[^:\n]*\s:\s/);
      expect(code).not.toMatch(/\[semver\]/i);
      expect(code).not.toMatch(/SemanticVersion/);
    }
  });

  test("the helper dot-sources its lib from its own folder, before any function", () => {
    expect(src).toContain("$NimbusLib = Join-Path $PSScriptRoot 'nimbus-install-helper-lib.ps1'");
    const dot = src.indexOf("try { . $NimbusLib }");
    expect(dot).toBeGreaterThan(src.indexOf("param("));
    expect(dot).toBeLessThan(src.indexOf("\nfunction "));
    // The lib only declares functions: no param block, no entry point, no side effect.
    expect(libSrc).not.toMatch(/^param\(/m);
    expect(libSrc).not.toContain("$MyInvocation");
    expect(libSrc).not.toMatch(/&\s+(\$\w+|\S+\.exe)\b/i);
    expect(libSrc).not.toMatch(
      /\b(Set-ItemProperty|Remove-Item|Stop-Process|Get-Process|New-Object|Add-Type)\b/,
    );
  });

  test("every native call is judged by exit code", () => {
    const lines = src.split(/\r?\n/);
    // Offset of line `n` in `src`, whatever its line endings.
    const lineStart = (n: number): number => {
      let at = 0;
      for (let k = 0; k < n; k++) at = src.indexOf("\n", at) + 1;
      return at;
    };
    // Any call-operator invocation: `& $anyVariable` or `& something.exe`, in any casing.
    const nativeCall = /&\s+(\$\w+|\S+\.exe)\b/i;
    const calls = lines.flatMap((line, i) =>
      !/^\s*#/.test(line) && nativeCall.test(line) ? [i] : [],
    );
    expect(calls.length).toBeGreaterThanOrEqual(3); // msiexec, `<cli> stop`, `<cli> --version`
    for (const i of calls) {
      const before = lines.slice(Math.max(0, i - 5), i).join("\n");
      expect(before).toContain('$ErrorActionPreference = "Continue"');
      const after = lines.slice(i, i + 4).join("\n");
      expect(after).toContain("$LASTEXITCODE");
      // Lexically enclosing blocks: none is a `try {`.
      const open: number[] = [];
      for (let k = 0; k < lineStart(i); k++) {
        if (src[k] === "{") open.push(k);
        else if (src[k] === "}") open.pop();
      }
      for (const k of open) expect(src.slice(Math.max(0, k - 12), k)).not.toMatch(/\btry\s*$/);
    }
  });
});

describe.skipIf(skip)("nimbus-install-helper.ps1 -InstDir", () => {
  // The installer strips -InstDir's trailing backslash and passes a drive root as `X:\.`
  // (installer-hooks.nsh, NIMBUS_EXEC_HELPER); `X:` alone would be drive-relative.
  test("ConvertTo-NimbusInstDir gives a drive root back its separator", async () => {
    const out = await ps.run(
      ["ConvertTo-NimbusInstDir"],
      String.raw`ConvertTo-Json -Compress -InputObject @(
  (ConvertTo-NimbusInstDir 'C:\.'),
  (ConvertTo-NimbusInstDir 'd:'),
  (ConvertTo-NimbusInstDir 'C:\'),
  (ConvertTo-NimbusInstDir 'C:\Users\o\AppData\Local\Programs\Nimbus\'),
  (ConvertTo-NimbusInstDir 'C:\Apps\.Nimbus')
)`,
    );
    expect(out).toEqual([
      "C:\\",
      "d:\\",
      "C:\\",
      String.raw`C:\Users\o\AppData\Local\Programs\Nimbus`,
      String.raw`C:\Apps\.Nimbus`,
    ]);
  });

  test("the entry point normalizes -InstDir through it", () => {
    expect(src).toMatch(/^\s*\$InstDir = ConvertTo-NimbusInstDir \$InstDir$/m);
  });
});

import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createPsRunner, HELPER, q, noPowerShell as skip } from "./nsis-install-helper-ps.ts";

/**
 * The Windows desktop installer's helper (Phase 9 slice 3b): the PATH edits, the stop decisions,
 * the msiexec exit rule and the file actions on temp dirs. Nothing here reads or writes the real
 * user PATH, the registry, MSI products or processes.
 */

setDefaultTimeout(30_000);
const ps = createPsRunner();
afterAll(() => ps.dispose());

const PATH_FNS = ["Test-PathSegmentEqual", "Add-PathEntry", "Remove-PathEntry"];
const NIMBUS_FILES = ["nimbus.exe", "nimbus-gateway.exe", "nimbus-sandbox-helper.exe", "vec0.dll"];

/** Runs `name path entry` for each case; returns `[Path, Changed]` per case. */
async function pathEdits(name: string, cases: [string, string][]): Promise<unknown> {
  const calls = cases.map(([p, e]) => `(${name} ${q(p)} ${q(e)})`).join(",\n  ");
  return ps.run(
    PATH_FNS,
    `$env:NIMBUS_HELPER_TEST_ROOT = 'C:\\Root'
$r = @(
  ${calls}
) | ForEach-Object { ,@($_.Path, $_.Changed) }
ConvertTo-Json -Compress -InputObject @($r)`,
  );
}

describe.skipIf(skip)("nimbus-install-helper.ps1 PATH edits", () => {
  test("Add-PathEntry is idempotent and case/trailing-slash insensitive", async () => {
    const ours = "C:\\Users\\u\\AppData\\Local\\Programs\\Nimbus\\";
    const out = await pathEdits("Add-PathEntry", [
      [`C:\\A;;${ours};`, "c:\\users\\u\\appdata\\local\\programs\\nimbus"],
      ["C:\\A;C:\\B", "C:\\New"],
      ["C:\\A;", "C:\\New"],
      ["", "C:\\New"],
      ["%JAVA_HOME%\\bin;C:\\A", "C:\\New"],
      ["%NIMBUS_HELPER_TEST_ROOT%\\bin", "C:\\Root\\bin"],
    ]);
    expect(out).toEqual([
      [`C:\\A;;${ours};`, false],
      ["C:\\A;C:\\B;C:\\New", true],
      ["C:\\A;C:\\New", true],
      ["C:\\New", true],
      ["%JAVA_HOME%\\bin;C:\\A;C:\\New", true],
      ["%NIMBUS_HELPER_TEST_ROOT%\\bin", false],
    ]);
  });

  test("Add-PathEntry from a null PATH", async () => {
    const out = await ps.run(
      PATH_FNS,
      `$e = Add-PathEntry $null 'C:\\New'
ConvertTo-Json -Compress -InputObject @($e.Path, $e.Changed)`,
    );
    expect(out).toEqual(["C:\\New", true]);
  });

  test("Remove-PathEntry removes only the equal entries and keeps the rest byte-for-byte", async () => {
    const out = await pathEdits("Remove-PathEntry", [
      ["C:\\A;C:\\X\\bin;C:\\B;c:\\x\\BIN\\", "C:\\X\\bin"],
      ["C:\\A;C:\\X\\binary;;C:\\X;", "C:\\X\\bin"],
      ["C:\\A;C:\\X\\bin;", "C:\\X\\bin"],
      ["%JAVA_HOME%\\bin;;C:\\X\\bin", "C:\\X\\bin"],
      ["%NIMBUS_HELPER_TEST_ROOT%\\bin;C:\\A", "C:\\Root\\bin"],
      ["C:\\X\\bin", "C:\\X\\bin\\"],
    ]);
    expect(out).toEqual([
      ["C:\\A;C:\\B", true],
      ["C:\\A;C:\\X\\binary;;C:\\X;", false],
      ["C:\\A;", true],
      ["%JAVA_HOME%\\bin;", true],
      ["C:\\A", true],
      ["", true],
    ]);
  });
});

describe.skipIf(skip)("nimbus-install-helper.ps1 stop decisions", () => {
  test("Test-ShouldRunNimbusStop: only a live nimbus-gateway or nimbus PID", async () => {
    const state = '{"pid":4242,"socketPath":"\\\\\\\\.\\\\pipe\\\\nimbus-gateway"}';
    const out = await ps.run(
      ["ConvertTo-NimbusExeBase", "Get-NimbusStatePid", "Test-ShouldRunNimbusStop"],
      `$s = ${q(state)}
ConvertTo-Json -Compress -InputObject @(
  (Test-ShouldRunNimbusStop $null 'nimbus-gateway'),
  (Test-ShouldRunNimbusStop '{not json' 'nimbus-gateway'),
  (Test-ShouldRunNimbusStop '{"socketPath":"x"}' 'nimbus-gateway'),
  (Test-ShouldRunNimbusStop '{"pid":"4242"}' 'nimbus-gateway'),
  (Test-ShouldRunNimbusStop '{"pid":-1}' 'nimbus-gateway'),
  (Test-ShouldRunNimbusStop $s $null),
  (Test-ShouldRunNimbusStop $s 'notepad'),
  (Test-ShouldRunNimbusStop $s 'C:\\Windows\\notepad.exe'),
  (Test-ShouldRunNimbusStop $s 'nimbus-gateway'),
  (Test-ShouldRunNimbusStop $s 'nimbus'),
  (Test-ShouldRunNimbusStop $s 'C:\\Users\\u\\AppData\\Local\\Programs\\Nimbus\\bin\\nimbus-gateway.exe'),
  (Test-ShouldRunNimbusStop $s 'C:\\x\\nimbus-gateway.exe.old'),
  (Get-NimbusStatePid $s)
)`,
    );
    expect(out).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
      true,
      true,
      true,
      4242,
    ]);
  });

  test("Test-NimbusWatchedProcess matches Nimbus executables, renamed ones included, under a watched dir", async () => {
    const out = await ps.run(
      ["ConvertTo-NimbusExeBase", "Test-NimbusWatchedProcess"],
      `$w = @('C:\\P\\Nimbus\\', 'C:\\P\\Nimbus\\bin')
$n = @('nimbus-desktop', 'nimbus', 'nimbus-gateway', 'nimbus-sandbox-helper')
ConvertTo-Json -Compress -InputObject @(
  (Test-NimbusWatchedProcess 'C:\\P\\Nimbus\\nimbus-desktop.exe' $w $n),
  (Test-NimbusWatchedProcess 'c:\\p\\nimbus\\BIN\\Nimbus-Gateway.EXE' $w $n),
  (Test-NimbusWatchedProcess 'C:\\P\\Nimbus\\bin\\nimbus-gateway.exe.old' $w $n),
  (Test-NimbusWatchedProcess 'C:\\P\\Nimbus\\bin\\nimbus.exe.new' $w $n),
  (Test-NimbusWatchedProcess 'C:\\P\\Nimbus\\other.exe' $w $n),
  (Test-NimbusWatchedProcess 'C:\\P\\NimbusX\\nimbus.exe' $w $n),
  (Test-NimbusWatchedProcess 'C:\\Elsewhere\\nimbus-gateway.exe' $w $n),
  (Test-NimbusWatchedProcess $null $w $n),
  (ConvertTo-NimbusExeBase 'C:\\a\\Nimbus-Gateway.exe.OLD')
)`,
    );
    expect(out).toEqual([true, true, true, true, false, false, false, false, "nimbus-gateway"]);
  });

  test("Test-MsiExitAccepted accepts 0, 1605 and 3010 only", async () => {
    const decided = await ps.run(
      ["Test-MsiExitAccepted"],
      "ConvertTo-Json -Compress -InputObject @(@(0, 1605, 3010, 1603, 1618, 1) | ForEach-Object { Test-MsiExitAccepted $_ })",
    );
    expect(decided).toEqual([true, true, true, false, false, false]);
  });

  test("Assert-NoNimbusSurvivors throws only when a watched process remains", async () => {
    const out = await ps.run(
      ["Assert-NoNimbusSurvivors"],
      `function Get-Outcome($s) { try { Assert-NoNimbusSurvivors -Survivors $s; 'ok' } catch { "threw: $($_.Exception.Message)" } }
ConvertTo-Json -Compress -InputObject @(
  (Get-Outcome @()),
  (Get-Outcome $null),
  (Get-Outcome @([pscustomobject]@{ ProcessName = 'nimbus-gateway'; Id = 42 }))
)`,
    );
    expect(Array.isArray(out) ? out.slice(0, 2) : out).toEqual(["ok", "ok"]);
    expect(Array.isArray(out) ? String(out[2]) : "").toMatch(
      /^threw: Nimbus is still running \(nimbus-gateway pid 42\)/,
    );
  });
});

describe.skipIf(skip)("nimbus-install-helper.ps1 file actions on temp dirs", () => {
  const REMOVE_FNS = ["Write-NimbusLog", "Get-NimbusScriptFileNames", "Remove-ScriptFiles"];

  test("Remove-ScriptFiles deletes only Nimbus files in the given bin dir", async () => {
    const bin = join(ps.scratch, "mixed", "bin");
    mkdirSync(bin, { recursive: true });
    for (const f of [...NIMBUS_FILES, "nimbus.exe.old", "nimbus-gateway.exe.new", "notes.txt"]) {
      writeFileSync(join(bin, f), "x");
    }
    await ps.run(REMOVE_FNS, `Remove-ScriptFiles -BinDir ${q(bin)}\n'null'`);
    expect(existsSync(bin)).toBe(true);
    expect(readdirSync(bin)).toEqual(["notes.txt"]);
  });

  test("Remove-ScriptFiles removes the bin dir when only Nimbus files were in it", async () => {
    const bin = join(ps.scratch, "only", "bin");
    mkdirSync(bin, { recursive: true });
    for (const f of [...NIMBUS_FILES, "vec0.dll.old"]) writeFileSync(join(bin, f), "x");
    await ps.run(REMOVE_FNS, `Remove-ScriptFiles -BinDir ${q(bin)}\n'null'`);
    expect(existsSync(bin)).toBe(false);
    expect(existsSync(join(ps.scratch, "only"))).toBe(true);
  });

  test("Remove-ScriptFiles on a missing bin dir does nothing", async () => {
    await ps.run(
      REMOVE_FNS,
      `Remove-ScriptFiles -BinDir ${q(join(ps.scratch, "absent", "bin"))}\n'null'`,
    );
    expect(existsSync(join(ps.scratch, "absent"))).toBe(false);
  });

  test("Get-NimbusScriptFiles lists the Nimbus files present", async () => {
    const bin = join(ps.scratch, "probe", "bin");
    mkdirSync(bin, { recursive: true });
    for (const f of ["nimbus.exe", "vec0.dll.new", "notes.txt"]) writeFileSync(join(bin, f), "x");
    const out = await ps.run(
      ["Get-NimbusScriptFileNames", "Get-NimbusScriptFiles"],
      `ConvertTo-Json -Compress -InputObject @{
  present = (@(Get-NimbusScriptFiles -BinDir ${q(bin)}) -join ',')
  absent = (@(Get-NimbusScriptFiles -BinDir ${q(join(ps.scratch, "nope"))}) -join ',')
}`,
    );
    expect(out).toEqual({ present: "nimbus.exe,vec0.dll.new", absent: "" });
  });

  // Parses (never runs) the whole helper, so a syntax error outside the extracted functions,
  // which only an installer would otherwise reach, fails here.
  test("the helper parses without errors", async () => {
    const out = await ps.run(
      [],
      `$tokens = $null; $errors = $null
[System.Management.Automation.Language.Parser]::ParseFile(${q(HELPER)}, [ref]$tokens, [ref]$errors) | Out-Null
ConvertTo-Json -Compress -InputObject (@($errors | ForEach-Object { $_.Message }) -join ' | ')`,
    );
    expect(out).toBe("");
  });
});

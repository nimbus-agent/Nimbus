import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { REFUSED_LINE, writeFakeCli } from "../install/windows/fake-cli.test-helpers.ts";
import {
  createPsRunner,
  HELPER,
  HELPER_LIB,
  helperSrc,
  q,
  noPowerShell as skip,
} from "./nsis-install-helper-ps.ts";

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

  // Restart Manager closes every program that holds one of the MSI's files open: a virus scanner,
  // a backup client, or the hosted runner's own agent, which took the CI machine offline.
  test("Invoke-MsiUninstall turns Restart Manager off, so no other program is closed", async () => {
    // A PowerShell function named msiexec.exe is called instead of the real program.
    const out = await ps.run(
      ["Write-NimbusLog", "Test-MsiExitAccepted", "Invoke-MsiUninstall"],
      `$script:NimbusLogPath = $null
$script:seen = @()
function msiexec.exe { $script:seen = @($args); $global:LASTEXITCODE = 0 }
Invoke-MsiUninstall -ProductCode '{00000000-0000-0000-0000-000000000000}' -MsiLogPath 'C:\\none.log'
ConvertTo-Json -Compress -InputObject @($script:seen)`,
    );
    expect(out).toEqual([
      "/x",
      "{00000000-0000-0000-0000-000000000000}",
      "/qn",
      "/norestart",
      "MSIRESTARTMANAGERCONTROL=Disable",
      "/l*v",
      "C:\\none.log",
    ]);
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

describe.skipIf(skip || process.platform !== "win32")(
  "nimbus-install-helper.ps1 and a gateway that refuses to stop",
  () => {
    test("nothing is force-stopped, and the message names the change", async () => {
      const dir = join(ps.scratch, "refused");
      mkdirSync(dir);
      const gateway = join(dir, "nimbus-gateway.exe");
      copyFileSync(
        join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "PING.EXE"),
        gateway,
      );
      await writeFakeCli(join(dir, "nimbus.exe"), 3, REFUSED_LINE);
      const running = Bun.spawn([gateway, "-n", "120", "127.0.0.1"], {
        stdout: "ignore",
        stderr: "ignore",
        windowsHide: true,
      });
      try {
        const state = join(dir, "gateway.json");
        writeFileSync(state, JSON.stringify({ pid: running.pid }));
        const out = await ps.run(
          [
            "Write-NimbusLog",
            "ConvertTo-NimbusExeBase",
            "Test-NimbusWatchedProcess",
            "Get-NimbusWatchedProcesses",
            "Wait-NimbusWatchedExit",
            "Read-NimbusGatewayState",
            "Get-NimbusStatePid",
            "Test-ShouldRunNimbusStop",
            "Get-NimbusStopRefusalText",
            "Assert-NoNimbusSurvivors",
            "Stop-NimbusProcesses",
          ],
          `$script:NimbusLogPath = $null
$said = 'no-throw'
try { Stop-NimbusProcesses -WatchDirs @(${q(dir)}) -CliCandidates @(${q(join(dir, "nimbus.exe"))}) -GatewayStatePath ${q(state)} -GraceSec 1 -ForceSec 1 } catch { $said = $_.Exception.Message }
ConvertTo-Json -Compress -InputObject @($said)`,
        );
        expect(out).toEqual([
          `${REFUSED_LINE} The Nimbus app was closed, but Nimbus itself was not stopped and goes on with the change. Run this again when it is done.`,
        ]);
        expect(running.exitCode).toBeNull();
      } finally {
        running.kill();
        await running.exited;
      }
    });

    test("a refusal that names no change still says why", async () => {
      const out = await ps.run(
        ["Get-NimbusStopRefusalText"],
        "ConvertTo-Json -Compress -InputObject @((Get-NimbusStopRefusalText @()), (Get-NimbusStopRefusalText @('x')))",
      );
      expect(out).toEqual([
        expect.stringMatching(/^An approved infrastructure change is running\. /),
        expect.stringMatching(/^An approved infrastructure change is running\. /),
      ]);
    });
  },
);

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

  // Parses (never runs) the whole helper and its lib, so a syntax error outside the extracted
  // functions, which only an installer would otherwise reach, fails here.
  test.each([HELPER, HELPER_LIB])("%s parses without errors", async (file) => {
    const out = await ps.run(
      [],
      `$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile(${q(file)}, [ref]$tokens, [ref]$errors)
ConvertTo-Json -Compress -InputObject @((@($errors | ForEach-Object { $_.Message }) -join ' | '), $ast.EndBlock.Statements.Count)`,
    );
    expect(Array.isArray(out) ? out[0] : out).toBe("");
    // A missing file parses to an empty script with no errors: this proves it was read.
    expect(Array.isArray(out) ? Number(out[1]) : 0).toBeGreaterThan(0);
  });

  // An unreadable gateway.json (locked by a writer, or denied) must not abort the install: the
  // stop step goes on to the watched-dir wait and force-stop without `nimbus stop`.
  test("Read-NimbusGatewayState logs an unreadable gateway.json and returns null", async () => {
    const dir = join(ps.scratch, "state");
    mkdirSync(dir, { recursive: true });
    const state = join(dir, "gateway.json");
    writeFileSync(state, '{"pid":4242}');
    const log = join(dir, "helper.log");
    const out = await ps.run(
      ["Write-NimbusLog", "Read-NimbusGatewayState"],
      `$script:NimbusLogPath = ${q(log)}
$ok = Read-NimbusGatewayState -Path ${q(state)}
$missing = Read-NimbusGatewayState -Path ${q(join(dir, "absent.json"))}
$none = Read-NimbusGatewayState -Path ''
$lock = [System.IO.File]::Open(${q(state)}, 'Open', 'ReadWrite', 'None')
try { $locked = Read-NimbusGatewayState -Path ${q(state)} } finally { $lock.Dispose() }
ConvertTo-Json -Compress -InputObject @($ok, $missing, $none, $locked, [System.IO.File]::ReadAllText(${q(log)}))`,
    );
    expect(Array.isArray(out) ? out.slice(0, 4) : out).toEqual(['{"pid":4242}', null, null, null]);
    expect(Array.isArray(out) ? String(out[4]) : "").toMatch(/gateway\.json unreadable: /);
  });

  // v12.6.0 → v12.7.0 on a real machine: the gateway was gone from the process list, but its exe
  // was still held, so NSIS stopped on "Error opening file for writing" after replacing
  // nimbus-desktop.exe alone. The stop step now waits for the files themselves.
  test("Wait-NimbusFilesWritable reports a file held with no sharing, and only until it is released", async () => {
    const dir = join(ps.scratch, "held");
    mkdirSync(dir, { recursive: true });
    const held = join(dir, "nimbus-gateway.exe");
    const free = join(dir, "nimbus.exe");
    writeFileSync(held, "x");
    writeFileSync(free, "x");
    const out = await ps.run(
      ["Test-NimbusFileWritable", "Wait-NimbusFilesWritable"],
      `$paths = @(${q(held)}, ${q(free)}, ${q(join(dir, "absent.dll"))})
$lock = [System.IO.File]::Open(${q(held)}, 'Open', 'Read', 'None')
try { $while = @(Wait-NimbusFilesWritable -Paths $paths -TimeoutSec 1) } finally { $lock.Dispose() }
$after = @(Wait-NimbusFilesWritable -Paths $paths -TimeoutSec 1)
ConvertTo-Json -Compress -InputObject @(@($while), $after.Count, (Test-NimbusFileWritable ${q(join(dir, "absent.dll"))}))`,
    );
    expect(out).toEqual([[held], 0, true]);
  });

  test("Wait-NimbusFilesWritable returns once a held file is released, before its timeout", async () => {
    const dir = join(ps.scratch, "release");
    mkdirSync(dir, { recursive: true });
    const held = join(dir, "nimbus-gateway.exe");
    writeFileSync(held, "x");
    // A second PowerShell holds the file for about 1.5 s; the wait has 20 s.
    const out = await ps.run(
      ["Test-NimbusFileWritable", "Wait-NimbusFilesWritable"],
      `# -WindowStyle exists only on Windows PowerShell and pwsh on Windows.
$hide = @{}; if ($IsWindows -or $PSVersionTable.PSEdition -eq 'Desktop') { $hide.WindowStyle = 'Hidden' }
$holder = Start-Process -PassThru @hide -FilePath (Get-Process -Id $PID).Path -ArgumentList @('-NoProfile', '-Command', "\`$f = [System.IO.File]::Open('${held.replace(/'/g, "''")}', 'Open', 'Read', 'None'); Start-Sleep -Milliseconds 1500; \`$f.Dispose()")
$deadline = (Get-Date).AddSeconds(10)
while ((Test-NimbusFileWritable ${q(held)}) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 50 }
$sawHeld = -not (Test-NimbusFileWritable ${q(held)})
$t = Get-Date
$left = @(Wait-NimbusFilesWritable -Paths @(${q(held)}) -TimeoutSec 20)
$ms = [int]((Get-Date) - $t).TotalMilliseconds
$holder.WaitForExit()
ConvertTo-Json -Compress -InputObject @($sawHeld, $left.Count, ($ms -lt 10000))`,
    );
    expect(out).toEqual([true, 0, true]);
  });

  test("both stop call sites wait for the install folder's files", () => {
    expect(
      helperSrc.match(/Stop-NimbusProcesses -WatchDirs [^\r\n]*-FilesDir \$InstDir/g)?.length,
    ).toBe(2);
    const stop = /function Stop-NimbusProcesses \{[\s\S]*?\n\}/.exec(helperSrc)?.[0] ?? "";
    expect(stop.indexOf("Assert-NoNimbusSurvivors")).toBeLessThan(
      stop.indexOf("Wait-NimbusFilesWritable"),
    );
  });

  test("Stop-NimbusProcesses reads gateway.json only through Read-NimbusGatewayState", () => {
    const stop = /function Stop-NimbusProcesses \{[\s\S]*?\n\}/.exec(helperSrc)?.[0] ?? "";
    expect(stop).toContain("$stateJson = Read-NimbusGatewayState -Path $GatewayStatePath");
    expect(stop).not.toContain("ReadAllText");
  });

  // Dot-sourcing defines functions only (the phases run when the script is invoked, never when
  // dot-sourced), so this proves the helper finds its lib beside it, as the smoke script relies on.
  test("dot-sourcing the helper brings in the lib's functions", async () => {
    const out = await ps.run(
      [],
      `. ${q(HELPER)}
ConvertTo-Json -Compress -InputObject @(
  (Add-PathEntry 'C:\\A' 'C:\\B').Path,
  [bool](Get-Command Set-UserPath -ErrorAction SilentlyContinue)
)`,
    );
    expect(out).toEqual(["C:\\A;C:\\B", true]);
  });
});

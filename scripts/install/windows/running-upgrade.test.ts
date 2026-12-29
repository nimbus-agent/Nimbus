import { expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { REFUSED_LINE, writeFakeCli } from "./fake-cli.test-helpers.ts";

// P2-23: upgrading while the gateway runs left a new nimbus.exe beside an old gateway, helper and
// vec0.dll. P2-02: the "About to install" list omitted vec0.dll.
const pwsh = Bun.which("pwsh") ?? Bun.which("powershell");
const skip = !pwsh;
const isWin = process.platform === "win32";
setDefaultTimeout(60_000);

const src = readFileSync(join(import.meta.dir, "install.ps1"), "utf8");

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

async function runPs(script: string): Promise<{ out: string; err: string; code: number }> {
  const proc = Bun.spawn([pwsh ?? "pwsh", "-NoProfile", "-Command", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return {
    out:
      code === 0
        ? out.trim()
        : `${out}
${err}`.trim(),
    err,
    code,
  };
}

const psq = (p: string): string => `'${p.replaceAll("'", "''")}'`;
const stopFns = (): string =>
  [
    "Get-NimbusInstallProcesses",
    "Wait-NimbusProcessExit",
    "Get-NimbusStopRefusal",
    "Stop-NimbusForInstall",
  ]
    .map(extractFunction)
    .join("\n");

test("install.ps1 stops running Nimbus processes before the first file is touched", () => {
  const stopCall = src.indexOf("Stop-NimbusForInstall -InstallDir $InstallDir");
  const swapCall = src.indexOf("Install-NimbusFilesAtomic -InstallDir $InstallDir -Files");
  expect(stopCall).toBeGreaterThan(-1);
  expect(swapCall).toBeGreaterThan(stopCall);
  // No Copy-Item of a binary anywhere before the stop step (the atomic helper stages from a list).
  expect(src.slice(0, stopCall)).not.toMatch(/Copy-Item -Path \$(Nimbus|Gateway|Helper|Vec0)Src/);
  // Graceful first, through the installed CLI; a failure to stop aborts with guidance.
  expect(extractFunction("Stop-NimbusForInstall")).toContain("Get-NimbusStopRefusal -Cli $cli");
  expect(extractFunction("Get-NimbusStopRefusal")).toMatch(/& \$Cli stop/);
  expect(src).toContain("could not be stopped. Run 'nimbus stop'");
  // The restart policy is stated to the user, not silent.
  expect(src).toContain("run 'nimbus start' to use the new version");
});

test("install.ps1 lists vec0.dll in the About-to-install binaries when present", () => {
  const vec = src.indexOf("$Vec0Src = @(");
  const about = src.indexOf('Write-Host "About to install Nimbus:"');
  expect(vec).toBeGreaterThan(-1);
  expect(vec).toBeLessThan(about);
  expect(src).toContain("if ($Vec0Src) { $binaryList += $Vec0Src }");
  expect(src).toContain("$($binaryList -join ', ')");
});

function stageDirs(): { root: string; install: string; srcDir: string } {
  const root = mkdtempSync(join(tmpdir(), "nimbus-atomic-"));
  const install = join(root, "bin");
  const srcDir = join(root, "src");
  mkdirSync(install);
  mkdirSync(srcDir);
  return { root, install, srcDir };
}

const listDir = (dir: string): string[] => [...new Bun.Glob("*").scanSync(dir)].sort();

test.skipIf(skip)(
  "Install-NimbusFilesAtomic replaces every file and leaves no staging files",
  async () => {
    const { root, install, srcDir } = stageDirs();
    try {
      for (const n of ["a.exe", "b.exe"]) {
        writeFileSync(join(install, n), `old-${n}`);
        writeFileSync(join(srcDir, n), `new-${n}`);
      }
      writeFileSync(join(srcDir, "c.dll"), "new-c.dll"); // absent from the install: a fresh file
      const { out, code } = await runPs(`$ErrorActionPreference='Stop'
${extractFunction("Install-NimbusFilesAtomic")}
$f = [ordered]@{ 'a.exe' = ${psq(join(srcDir, "a.exe"))}; 'b.exe' = ${psq(join(srcDir, "b.exe"))}; 'c.dll' = ${psq(join(srcDir, "c.dll"))} }
Install-NimbusFilesAtomic -InstallDir ${psq(install)} -Files $f
'ok'`);
      expect({ out, code }).toEqual({ out: "ok", code: 0 });
      expect(readFileSync(join(install, "a.exe"), "utf8")).toBe("new-a.exe");
      expect(readFileSync(join(install, "b.exe"), "utf8")).toBe("new-b.exe");
      expect(readFileSync(join(install, "c.dll"), "utf8")).toBe("new-c.dll");
      expect(listDir(install)).toEqual(["a.exe", "b.exe", "c.dll"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(skip)(
  "Install-NimbusFilesAtomic changes nothing when a source is missing",
  async () => {
    const { root, install, srcDir } = stageDirs();
    try {
      writeFileSync(join(install, "a.exe"), "old-a");
      writeFileSync(join(install, "b.exe"), "old-b");
      writeFileSync(join(srcDir, "a.exe"), "new-a");
      const { out, code } = await runPs(`${extractFunction("Install-NimbusFilesAtomic")}
$f = [ordered]@{ 'a.exe' = ${psq(join(srcDir, "a.exe"))}; 'b.exe' = ${psq(join(srcDir, "missing.exe"))} }
try { Install-NimbusFilesAtomic -InstallDir ${psq(install)} -Files $f; 'no-throw' } catch { 'threw' }`);
      expect({ out, code }).toEqual({ out: "threw", code: 0 });
      expect(readFileSync(join(install, "a.exe"), "utf8")).toBe("old-a");
      expect(readFileSync(join(install, "b.exe"), "utf8")).toBe("old-b");
      expect(listDir(install)).toEqual(["a.exe", "b.exe"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(skip || !isWin)(
  "Install-NimbusFilesAtomic restores the previous files when a later target is locked",
  async () => {
    const { root, install, srcDir } = stageDirs();
    try {
      for (const n of ["a.exe", "b.exe", "c.exe"]) {
        writeFileSync(join(install, n), `old-${n}`);
        writeFileSync(join(srcDir, n), `new-${n}`);
      }
      // c.exe is held open without share-delete, like a running image: it cannot be renamed.
      const { out, code } = await runPs(`${extractFunction("Install-NimbusFilesAtomic")}
$lock = [System.IO.File]::Open(${psq(join(install, "c.exe"))}, 'Open', 'Read', 'Read')
try {
  $f = [ordered]@{ 'a.exe' = ${psq(join(srcDir, "a.exe"))}; 'b.exe' = ${psq(join(srcDir, "b.exe"))}; 'c.exe' = ${psq(join(srcDir, "c.exe"))} }
  try { Install-NimbusFilesAtomic -InstallDir ${psq(install)} -Files $f; 'no-throw' } catch { 'threw: ' + $_.Exception.Message }
} finally { $lock.Close() }`);
      expect(code).toBe(0);
      expect(out).toContain("threw:");
      expect(out).toContain("previous install was restored");
      for (const n of ["a.exe", "b.exe", "c.exe"]) {
        expect(readFileSync(join(install, n), "utf8")).toBe(`old-${n}`);
      }
      expect(listDir(install)).toEqual(["a.exe", "b.exe", "c.exe"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// A fake "gateway": a copy of cmd.exe named nimbus-gateway.exe inside a temp install dir, sleeping.
// Cleanup is by the pid this test started, never by image name (that could hit a real gateway).
test.skipIf(skip || !isWin)(
  "Stop-NimbusForInstall stops a process running from the install dir and reports the gateway",
  async () => {
    const { root, install } = stageDirs();
    try {
      const fake = join(install, "nimbus-gateway.exe");
      copyFileSync(join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "cmd.exe"), fake);
      const { out, err, code } = await runPs(`$ErrorActionPreference = "Stop"
${stopFns()}
$p = Start-Process -FilePath ${psq(fake)} -ArgumentList '/c','ping -n 120 127.0.0.1 >nul' -PassThru -WindowStyle Hidden
try {
  Start-Sleep -Milliseconds 800
  $before = @(Get-NimbusInstallProcesses -InstallDir ${psq(install)}).Count
  $r = Stop-NimbusForInstall -InstallDir ${psq(install)} -GraceSec 1 -ForceSec 10
  $after = @(Get-NimbusInstallProcesses -InstallDir ${psq(install)}).Count
  "$before $after $($r.GatewayWasRunning) $($r.Stopped)"
} finally { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
exit 0`);
      expect(code, out).toBe(0);
      expect(out.split("\n").pop()?.trim(), `${out}\n${err}`).toBe("1 0 True 1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(skip || !isWin)(
  "a refused stop ends the installer before anything is force-stopped",
  async () => {
    const { root, install } = stageDirs();
    try {
      const fake = join(install, "nimbus-gateway.exe");
      copyFileSync(join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "cmd.exe"), fake);
      await writeFakeCli(join(install, "nimbus.exe"), 3, REFUSED_LINE);
      const { out, code } = await runPs(`$ErrorActionPreference = "Stop"
${stopFns()}
$p = Start-Process -FilePath ${psq(fake)} -ArgumentList '/c','ping -n 120 127.0.0.1 >nul' -PassThru -WindowStyle Hidden
try {
  Start-Sleep -Milliseconds 800
  $said = 'no-throw'
  try { Stop-NimbusForInstall -InstallDir ${psq(install)} -GraceSec 1 -ForceSec 1 | Out-Null } catch { $said = $_.Exception.Message }
  $said
  "alive $(-not $p.HasExited)"
} finally { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
exit 0`);
      expect(code, out).toBe(0);
      expect(out).toContain(
        `Nimbus was not stopped. ${REFUSED_LINE} Re-run this installer when it is done. Nothing was changed.`,
      );
      expect(out).toContain("alive True");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(skip || !isWin)(
  "only exit code 3 is a refusal, and never one left over from an earlier program",
  async () => {
    const { root } = stageDirs();
    try {
      await Promise.all([
        writeFakeCli(join(root, "refuses.exe"), 3, "something else"),
        writeFakeCli(join(root, "fails.exe"), 1, REFUSED_LINE),
      ]);
      writeFileSync(join(root, "broken.exe"), "not a program");
      const { out, code } = await runPs(`$ErrorActionPreference = "Stop"
${extractFunction("Get-NimbusStopRefusal")}
$global:LASTEXITCODE = 3
$r = @('refuses', 'fails', 'broken') | ForEach-Object {
  $why = Get-NimbusStopRefusal -Cli (Join-Path ${psq(root)} "$_.exe")
  $global:LASTEXITCODE = 3
  if ($null -eq $why) { 'none' } else { $why }
}
$r -join '|'
exit 0`);
      expect(code, out).toBe(0);
      expect(out.split("\n").pop()?.trim()).toBe(
        "An approved infrastructure change is running.|none|none",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(skip)(
  "Stop-NimbusForInstall is a no-op when nothing runs from the install dir",
  async () => {
    const { root, install } = stageDirs();
    try {
      const { out, code } = await runPs(`${stopFns()}
$r = Stop-NimbusForInstall -InstallDir ${psq(install)}
"$($r.GatewayWasRunning) $($r.Stopped)"`);
      expect({ out, code }).toEqual({ out: "False 0", code: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// A program that ends between two reads of its path has none at the second read.
test.skipIf(skip)("a program that ends during the scan does not break it", async () => {
  const { root, install } = stageDirs();
  try {
    const { out, code } = await runPs(`$ErrorActionPreference = 'Stop'
${stopFns()}
$script:reads = 0
function Get-Process {
  [CmdletBinding()] param()
  $ending = [pscustomobject]@{ Id = 1 }
  $ending | Add-Member -MemberType ScriptProperty -Name Path -Value {
    $script:reads++
    if ($script:reads -eq 1) { 'ending.exe' }
  }
  $ending
}
@(Get-NimbusInstallProcesses -InstallDir ${psq(install)}).Count`);
    expect({ out, code }).toEqual({ out: "0", code: 0 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// CodeRabbit on #2225: two installers for one directory share the .new/.old paths, so the
// install section is serialised by an exclusive lock taken BEFORE the stop step.
test("the install-dir lock is taken before the stop step and released in the finally", () => {
  const lockCall = src.indexOf("$installLock = Lock-NimbusInstallDir -InstallDir $InstallDir");
  const stopCall = src.indexOf("Stop-NimbusForInstall -InstallDir $InstallDir");
  expect(lockCall).toBeGreaterThan(0);
  expect(lockCall).toBeLessThan(stopCall);
  expect(src).toMatch(/\} finally \{\s+if \(\$installLock\) \{ \$installLock\.Dispose\(\) \}/);
});

test.skipIf(skip)(
  "a second installer cannot take the lock; it is free again once released",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "nimbus-lock-"));
    try {
      const script = `${extractFunction("Lock-NimbusInstallDir")}
$a = Lock-NimbusInstallDir -InstallDir ${psq(root)}
$second = 'acquired'
try { $b = Lock-NimbusInstallDir -InstallDir ${psq(root)}; $b.Dispose() } catch { $second = $_.Exception.Message }
$a.Dispose()
$existsAfter = Test-Path -LiteralPath (Join-Path ${psq(root)} '.nimbus-install.lock')
$c = Lock-NimbusInstallDir -InstallDir ${psq(root)}; $c.Dispose()
@{ second = $second; existsAfter = $existsAfter; third = 'acquired' } | ConvertTo-Json -Compress`;
      const { out, code } = await runPs(script);
      expect(code).toBe(0);
      const r = JSON.parse(out.trim()) as { second: string; existsAfter: boolean; third: string };
      expect(r.second).toContain("Another Nimbus installer is using");
      expect(r.existsAfter).toBe(false); // deleted on close: a crashed installer leaves no stale lock
      expect(r.third).toBe("acquired");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// CodeRabbit on #2225: a recovery step can fail (a CLI started after its swap holds its image), so
// the rollback must never claim "restored" then; it keeps the .old backups and says what is left.
test("a failed rollback step is reported as incomplete and keeps the .old backups", () => {
  const fn = extractFunction("Install-NimbusFilesAtomic");
  expect(fn).toContain("$unrestored += ");
  expect(fn).toContain("the rollback is INCOMPLETE for:");
  expect(fn).toContain("The previous versions are kept as '<name>.old'");
  // The recovery moves are no longer silenced.
  expect(fn).not.toMatch(
    /Move-Item -LiteralPath \(\$dest \+ '\.old'\) -Destination \$dest -Force -ErrorAction SilentlyContinue/,
  );
  // "restored" is claimed only on the path where every recovery step succeeded.
  const incomplete = fn.indexOf("if ($unrestored.Count -gt 0)");
  const restored = fn.indexOf("The previous install was restored");
  expect(incomplete).toBeGreaterThan(0);
  expect(restored).toBeGreaterThan(incomplete);
});

// Phase 9 slice 7b: `nimbus update` runs install.ps1 from the installed nimbus.exe and waits for it,
// naming itself in NIMBUS_INSTALL_PARENT_PID. That process is spared; a gateway with the same pid
// value, or any other image, is not.
test.skipIf(skip || !isWin)(
  "Get-NimbusInstallProcesses spares only the parent nimbus.exe named in NIMBUS_INSTALL_PARENT_PID",
  async () => {
    const { root, install } = stageDirs();
    try {
      const cmd = join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "cmd.exe");
      const cli = join(install, "nimbus.exe");
      const gw = join(install, "nimbus-gateway.exe");
      copyFileSync(cmd, cli);
      copyFileSync(cmd, gw);
      const { out, code } = await runPs(`${extractFunction("Get-NimbusInstallProcesses")}
$c = Start-Process -FilePath ${psq(cli)} -ArgumentList '/c','ping -n 60 127.0.0.1 >nul' -PassThru -WindowStyle Hidden
$g = Start-Process -FilePath ${psq(gw)} -ArgumentList '/c','ping -n 60 127.0.0.1 >nul' -PassThru -WindowStyle Hidden
try {
  Start-Sleep -Milliseconds 800
  $env:NIMBUS_INSTALL_PARENT_PID = ''
  $none = @(Get-NimbusInstallProcesses -InstallDir ${psq(install)}).Count
  $env:NIMBUS_INSTALL_PARENT_PID = "$($c.Id)"
  $spared = @(Get-NimbusInstallProcesses -InstallDir ${psq(install)})
  $env:NIMBUS_INSTALL_PARENT_PID = "$($g.Id)"
  $notGateway = @(Get-NimbusInstallProcesses -InstallDir ${psq(install)}).Count
  $env:NIMBUS_INSTALL_PARENT_PID = 'junk'
  $junk = @(Get-NimbusInstallProcesses -InstallDir ${psq(install)}).Count
  "$none $($spared.Count) $([System.IO.Path]::GetFileName($spared[0].Path)) $notGateway $junk"
} finally {
  Stop-Process -Id $c.Id -Force -ErrorAction SilentlyContinue
  Stop-Process -Id $g.Id -Force -ErrorAction SilentlyContinue
}
exit 0`);
      expect(code).toBe(0);
      expect(out.split("\n").pop()?.trim()).toBe("2 1 nimbus-gateway.exe 2 2");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("install.ps1 takes -ChecksumsFile only with -FromRelease, and then skips the fetch and the .asc", () => {
  expect(src).toMatch(/\[string\]\$ChecksumsFile/);
  expect(src).toContain(
    'if (-not $FromRelease) { throw "-ChecksumsFile needs -FromRelease <ver>." }',
  );
  expect(src).toContain("Copy-Item -LiteralPath $ChecksumsFile -Destination $sumsPath");
  expect(src).toMatch(
    /if \(\$ChecksumsFile\) \{\s+Write-Host "OK: SHA256SUMS signature checked by the caller/,
  );
});

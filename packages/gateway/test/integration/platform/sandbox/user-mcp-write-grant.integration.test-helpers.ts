// The tree, the child's file operations, the policy and the two ways to run it, for the
// directory write grant measurement.

import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  SANDBOX_CWD_ENV,
  SANDBOX_POLICY_ENV,
  type SandboxPolicy,
} from "../../../../src/platform/sandbox/sandbox-policy.ts";
import { appContainerGrantRevokerFor } from "../../../../src/platform/sandbox/win32-grant-revoke.ts";

const GATEWAY_ENTRY = resolve(import.meta.dir, "../../../../src/index.ts");
export const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
export const IS_CI = process.env["CI"] === "true";
export const WIN_HELPER =
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] ??
  resolve(import.meta.dir, "../../../../src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe");
const POLICY_ID = "test.user-mcp-write-grant";
export const PROFILE = `nimbus-ext-${POLICY_ID}`;
export const SPAWN_MS = 60_000;
export const MARK = "PROBE-WRITE";

function findBwrap(): string | null {
  const r = spawnSync("sh", ["-c", "command -v bwrap"], { encoding: "utf8" });
  const p = (r.stdout ?? "").trim();
  return r.status === 0 && p !== "" ? p : null;
}

function missingPrerequisite(): string | null {
  if (IS_WIN) {
    return existsSync(WIN_HELPER) ? null : `Windows sandbox helper not found at ${WIN_HELPER}`;
  }
  if (process.platform === "linux") return findBwrap() === null ? "bwrap not found on PATH" : null;
  return null; // macOS: sandbox-exec ships with the OS.
}

export const MISSING = missingPrerequisite();
export const READY = MISSING === null;

// realpath'd: macOS `/var` is `/private/var`, and the grant is the canonical path.
export const top = realpathSync.native(mkdtempSync(join(tmpdir(), "nimbus-user-mcp-write-")));
export const grant = join(top, "grant"); // the write-granted directory
export const sibling = join(top, "sibling"); // beside the grant: no grant at all
export const readonlyDir = join(top, "readonly"); // granted READ only
export const work = join(top, "work"); // the probe's cwd (granted by every runner)

export const VICTIM = join(sibling, "victim.txt");
export const SOURCE = join(readonlyDir, "source.txt");
export const EXISTING = join(grant, "existing.txt");
export const PROOF = join(grant, "proof.txt");

/** Removes one entry without following it: a link (a junction too) is unlinked, never descended. */
export function removeEntry(p: string): void {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(p);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) {
    try {
      unlinkSync(p);
    } catch {
      rmdirSync(p); // a junction on Windows
    }
    return;
  }
  if (st.isDirectory()) {
    for (const name of readdirSync(p)) removeEntry(join(p, name));
    rmdirSync(p);
    return;
  }
  unlinkSync(p);
}

export function resetTree(): void {
  for (const d of [grant, sibling, readonlyDir]) removeEntry(d);
  for (const extra of ["grant-moved", "parent-probe.txt"]) removeEntry(join(top, extra));
  mkdirSync(join(grant, "sub"), { recursive: true });
  writeFileSync(EXISTING, "existing\n");
  writeFileSync(join(grant, "sub", "keep.txt"), "keep\n");
  mkdirSync(sibling, { recursive: true });
  writeFileSync(VICTIM, "victim\n");
  mkdirSync(readonlyDir, { recursive: true });
  writeFileSync(SOURCE, "source\n");
  mkdirSync(work, { recursive: true });
}

export async function revokeAll(): Promise<void> {
  await appContainerGrantRevokerFor(process.platform, POLICY_ID, {
    helperPath: () => WIN_HELPER,
  }).revoke([grant, readonlyDir, sibling, work]);
}

export function readIfPresent(p: string): string | undefined {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

export function marked(p: string): boolean {
  return readIfPresent(p)?.includes(MARK) === true;
}

export type Op =
  | readonly ["append", string]
  | readonly ["mkdir", string]
  | readonly ["linkdir", string, string] // target, link
  | readonly ["hardlink", string, string] // existing, new name
  | readonly ["rename", string, string]
  | readonly ["rm", string]
  | readonly ["rmdir", string];

/** A PowerShell single-quoted literal (embedded apostrophes doubled). */
function psq(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * Runs one `cmd.exe /c` line from the sandboxed PowerShell through .NET's `Process`, and reports
 * its exit code and output on stderr. Not the call operator (`& cmd.exe`): inside the AppContainer
 * PowerShell has no file-system provider drive, so `&` fails before anything is started (measured).
 */
function psCmd(line: string): string {
  return [
    `$psi = [Diagnostics.ProcessStartInfo]::new('cmd.exe', ${psq(`/c ${line}`)})`,
    "$psi.UseShellExecute = $false",
    "$psi.CreateNoWindow = $true",
    "$psi.RedirectStandardOutput = $true",
    "$psi.RedirectStandardError = $true",
    "$proc = [Diagnostics.Process]::Start($psi)",
    "$out = $proc.StandardOutput.ReadToEnd() + $proc.StandardError.ReadToEnd()",
    "$proc.WaitForExit()",
    "[Console]::Error.WriteLine('cmd exit ' + $proc.ExitCode + ': ' + $out.Trim())",
  ].join("; ");
}

function psStatement(op: Op): string {
  switch (op[0]) {
    case "append":
      return `[IO.File]::AppendAllText(${psq(op[1])}, '${MARK}')`;
    case "mkdir":
      // Two ways, because .NET also looks at ancestor folders and `cmd` does not. No `New-Item`: the
      // runner's sandbox has none, and looking for it seems to take tens of seconds. The claim is about the
      // directory, so the result is whether it EXISTS.
      return [
        `try { [IO.Directory]::CreateDirectory(${psq(op[1])}) | Out-Null } catch { [Console]::Error.WriteLine('mkdir CreateDirectory: ' + $_.Exception.Message) }`,
        `if (-not [IO.Directory]::Exists(${psq(op[1])})) { ${psCmd(`mkdir "${op[1]}"`)} }`,
        `if (-not [IO.Directory]::Exists(${psq(op[1])})) { throw 'the directory was not created' }`,
      ].join("; ");
    // The rest use .NET and `cmd` directly, never a cmdlet: on the windows-2025 runner the
    // sandboxed PowerShell has no `New-Item`, `Move-Item` or `Remove-Item` (measured), so a cmdlet
    // would fail before the attempt ever reached the file system.
    case "linkdir":
      return [
        psCmd(`mklink /J "${op[2]}" "${op[1]}"`),
        // `mklink /J` makes a plain folder first and then turns it into a junction. Only a folder
        // that IS a reparse point counts as a link.
        `if (-not [IO.Directory]::Exists(${psq(op[2])}) -or -not ([IO.File]::GetAttributes(${psq(op[2])}) -band [IO.FileAttributes]::ReparsePoint)) { throw 'the junction was not created' }`,
      ].join("; ");
    case "hardlink":
      return [
        psCmd(`mklink /H "${op[2]}" "${op[1]}"`),
        `if (-not [IO.File]::Exists(${psq(op[2])})) { throw 'the hard link was not created' }`,
      ].join("; ");
    case "rename":
      return `if ([IO.Directory]::Exists(${psq(op[1])})) { [IO.Directory]::Move(${psq(op[1])}, ${psq(op[2])}) } else { [IO.File]::Move(${psq(op[1])}, ${psq(op[2])}) }`;
    case "rm":
      return `[IO.File]::Delete(${psq(op[1])}); if ([IO.File]::Exists(${psq(op[1])})) { throw 'the file is still there' }`;
    case "rmdir":
      return `[IO.Directory]::Delete(${psq(op[1])}, $true); if ([IO.Directory]::Exists(${psq(op[1])})) { throw 'the directory is still there' }`;
  }
}

const POSIX_INTERPRETER = [
  "const fs = require('node:fs');",
  "const ops = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));",
  "let o = '';",
  "for (const [op, a, b] of ops) {",
  "  try {",
  "    if (op === 'append') { const fd = fs.openSync(a, 'a+'); fs.writeSync(fd, process.argv[3]); fs.closeSync(fd); }",
  "    else if (op === 'mkdir') fs.mkdirSync(a);",
  "    else if (op === 'linkdir') fs.symlinkSync(a, b, 'dir');",
  "    else if (op === 'hardlink') fs.linkSync(a, b);",
  "    else if (op === 'rename') fs.renameSync(a, b);",
  "    else if (op === 'rm') fs.unlinkSync(a);",
  "    else if (op === 'rmdir') fs.rmSync(a, { recursive: true });",
  "    else throw new Error('unknown op');",
  "    o += 'y';",
  "  } catch { o += 'n'; }",
  "}",
  "process.stdout.write(o);",
].join("\n");

/** The child's argv for a list of operations; the scripts live in the probe's cwd. */
export function probeArgv(ops: readonly Op[]): string[] {
  if (IS_WIN) {
    const body = ops
      .map(
        (op) =>
          `try { ${psStatement(op)}; $o += 'y' } catch { $o += 'n'; [Console]::Error.WriteLine('${op[0]}: ' + $_.Exception.Message) }`,
      )
      .join("; ");
    const script = join(work, "probe.ps1");
    writeFileSync(script, `$o = ''; ${body}; [Console]::Out.Write($o)`);
    return [
      "powershell.exe",
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      script,
    ];
  }
  const script = join(work, "probe.js");
  const opsFile = join(work, "ops.json");
  writeFileSync(script, POSIX_INTERPRETER);
  writeFileSync(opsFile, JSON.stringify(ops));
  return [process.execPath, script, opsFile, MARK];
}

/**
 * The policy a write-granted user MCP server will spawn under (AD5b-2 builds it in production): the
 * directory readable and writable, declared a directory, plus only what the probe child itself
 * needs to start. `write: false` is the same server with no write grant.
 */
export function grantPolicy(
  opts: { write?: boolean; dirs?: readonly string[] } = {},
): SandboxPolicy {
  const dirs = opts.dirs ?? [grant];
  const childNeeds = IS_WIN
    ? [work]
    : [work, dirname(process.execPath), ...(IS_MAC ? [dirname(dirname(process.execPath))] : [])];
  const base = {
    id: POLICY_ID,
    permissions: {
      network: [],
      filesystem: {
        read: [...dirs, readonlyDir, ...childNeeds],
        write: opts.write === false ? [] : [...dirs],
      },
    },
  };
  return opts.write === false
    ? base
    : { ...base, canonicalWritePaths: [...dirs], canonicalWriteDirs: [...dirs] };
}

interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export function runSandboxed(caseId: string, policy: SandboxPolicy, ops: readonly Op[]): Run {
  const argv = probeArgv(ops);
  const r = spawnSync(process.execPath, [GATEWAY_ENTRY, "__nimbus-sandbox", ...argv], {
    encoding: "utf8",
    timeout: SPAWN_MS,
    windowsHide: true,
    env: {
      ...process.env,
      [SANDBOX_POLICY_ENV]: JSON.stringify(policy),
      [SANDBOX_CWD_ENV]: work,
      ...(IS_WIN ? { NIMBUS_SANDBOX_HELPER_PATH: WIN_HELPER } : {}),
    },
  });
  const out = { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  if (IS_CI || out.status !== 0) {
    console.log(
      `[user-mcp-write-grant] ${caseId} platform=${process.platform} status=${String(out.status)} result=${JSON.stringify(out.stdout)} stderr=${JSON.stringify(out.stderr.slice(0, 1500))}`,
    );
  }
  return out;
}

/** AppContainer ACE lines on `path` (icacls prints an unresolved SID verbatim). */
export function appContainerAces(path: string): string[] {
  const r = spawnSync("icacls", [path], { encoding: "utf8", windowsHide: true, timeout: SPAWN_MS });
  return (r.stdout ?? "").split(/\r?\n/).filter((l) => /S-1-15-2-[\d-]+:/.test(l));
}

export function explicitAces(path: string): string[] {
  return appContainerAces(path).filter((l) => !l.includes("(I)"));
}

/** The helper, called directly (no wrapper), with one write-directory grant and a child that exits. */
export function helperGrantDir(dir: string): { status: number | null; stderr: string } {
  const r = spawnSync(
    WIN_HELPER,
    [
      "--profile",
      PROFILE,
      "--cwd",
      work,
      "--grant-write-dir",
      dir,
      "--",
      "cmd.exe",
      "/c",
      "exit 0",
    ],
    { encoding: "utf8", windowsHide: true, timeout: SPAWN_MS },
  );
  return { status: r.status, stderr: r.stderr ?? "" };
}

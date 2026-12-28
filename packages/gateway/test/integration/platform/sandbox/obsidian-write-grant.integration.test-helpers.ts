import { afterAll } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { obsidianSpawnManifest } from "../../../../src/connectors/lazy-mesh/connector-spawns.ts";
import {
  type DailyNoteGrantDeps,
  obsidianDailyNoteGrant,
} from "../../../../src/connectors/lazy-mesh/obsidian-daily-note-grant.ts";
import { discoverVaultsForWriteGrant } from "../../../../src/connectors/obsidian-discovery.ts";
import {
  policyFromManifest,
  SANDBOX_CWD_ENV,
  SANDBOX_POLICY_ENV,
  type SandboxPolicy,
} from "../../../../src/platform/sandbox/sandbox-policy.ts";
import { appContainerGrantRevokerFor } from "../../../../src/platform/sandbox/win32-grant-revoke.ts";

/**
 * Phase 9.7 B4b (I15): the Obsidian write grant is ONE FILE per vault, today's daily note (the
 * owner's ruling on the final review's finding 1), under the REAL sandbox of whichever OS runs this
 * file, through the real `__nimbus-sandbox` role.
 *
 * The policy is the one `startObsidianMcp` builds (`obsidianSpawnManifest` over the files
 * `obsidianDailyNoteGrant` prepares on the host), plus only what the probe child itself needs to
 * start (its own script directory as cwd, and on Linux/macOS the Bun binary). The child tries to
 * APPEND to each target, today's note the way the connector does (`mkdir -p` its folder, then open
 * `a+`), and the result is read from the HOST filesystem afterwards: an errno differs per OS, a file
 * that did or did not change does not. A control run of the same script UNSANDBOXED writes every
 * target, so a refusal is the sandbox's and not a broken probe.
 *
 * Which OS runs what: every case runs on Linux (bwrap), macOS (sandbox-exec) and Windows
 * (AppContainer helper), each on its own PR leg; the revoke premise and the ACE-shape case are
 * Windows only. Same readiness guard as `exec-sandbox.test.ts`: a missing prerequisite skips locally
 * but FAILS on CI. `spawnSync` throughout, bounded: an async `node:child_process` spawn inside a test
 * worker can lose its child's exit on macOS (oven-sh/bun#41024). Windows uses a TEST policy id
 * (`test.obsidian-write-grant`), so the real `nimbus-ext-com.nimbus.obsidian` profile is untouched.
 */

export const GATEWAY_ENTRY = resolve(import.meta.dir, "../../../../src/index.ts");
export const IS_WIN = process.platform === "win32";
export const IS_CI = process.env["CI"] === "true";
export const WIN_HELPER =
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] ??
  resolve(import.meta.dir, "../../../../src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe");
export const POLICY_ID = "test.obsidian-write-grant";
export const PROFILE = `nimbus-ext-${POLICY_ID}`;
export const SPAWN_MS = 60_000;
export const NOW = new Date(Date.UTC(2026, 10, 5, 12));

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

export function linkDir(target: string, link: string): void {
  symlinkSync(target, link, IS_WIN ? "junction" : "dir");
}
export const MARK = "PROBE-WRITE";

/**
 * The text of `p`, or `undefined` when it cannot be read: one read, never an exists-then-read pair
 * (CodeQL js/file-system-race). A path that is gone, or is a folder, reads as `undefined`.
 */
export function readIfPresent(p: string): string | undefined {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * ONE open of `p`, and everything asserted about it from that descriptor: whether it is a regular
 * file, its inode and its text. Off win32 the open does not follow a final symlink (`O_NOFOLLOW`),
 * so a note swapped for a symlink reads as `undefined`, as `lstat` would have refused it. A folder
 * opens on POSIX (then `isFile` is false) and does not on Windows (`undefined`).
 */
export function openedFile(p: string): { isFile: boolean; ino: number; text: string } | undefined {
  let fd: number;
  try {
    fd = openSync(p, IS_WIN ? fsConstants.O_RDONLY : fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    return { isFile: st.isFile(), ino: st.ino, text: st.isFile() ? readFileSync(fd, "utf8") : "" };
  } finally {
    closeSync(fd);
  }
}

/** Truncate `p` IN PLACE through its own descriptor when it can be opened (it keeps its ACE). */
export function truncateIfPresent(p: string): void {
  let fd: number;
  try {
    fd = openSync(p, "r+");
  } catch {
    return;
  }
  try {
    ftruncateSync(fd, 0);
  } finally {
    closeSync(fd);
  }
}

/** A PowerShell single-quoted literal (embedded apostrophes doubled). */
export function psq(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

export interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * The stored inheritance flags of each explicit AppContainer ACE on `path`, read with Windows PowerShell and
 * .NET `File.GetAccessControl` (icacls never prints `(OI)`/`(CI)` for a file, so it cannot show them;
 * the `Get-Acl` cmdlet is avoided: its module does not load when 5.1 inherits a pwsh 7 PSModulePath).
 */
export function appContainerInheritance(path: string): string[] {
  const ps = `[System.IO.File]::GetAccessControl('${path.replace(/'/g, "''")}').GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -like 'S-1-15-2-*' } | ForEach-Object { $_.InheritanceFlags.ToString() }`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    encoding: "utf8",
    windowsHide: true,
    timeout: SPAWN_MS,
  });
  return (r.stdout ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
}

/** AppContainer ACE lines on `path` (icacls prints an unresolved SID verbatim). */
export function appContainerAces(path: string): string[] {
  const r = spawnSync("icacls", [path], { encoding: "utf8", windowsHide: true, timeout: SPAWN_MS });
  return (r.stdout ?? "").split(/\r?\n/).filter((l) => /S-1-15-2-[\d-]+:/.test(l));
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupObsidianWriteGrantIntegrationTests() {
  // realpath'd: macOS `/var` is `/private/var`, and the grant is the canonical path.
  const top = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-obsidian-grant-")));

  const root = join(top, "notes"); // the configured [[filesystem.roots]] entry

  const vaultA = join(root, "vaultA");

  const plain = join(root, "plain"); // under the root, in no vault

  const outside = join(top, "outside"); // a sibling of the root

  const work = join(top, "work"); // the probe's cwd (granted by every runner), outside the root

  const linkOut = join(vaultA, "escape"); // a link inside the vault to `outside`

  const today = join(vaultA, "Daily", "2026-11-05.md");

  mkdirSync(join(vaultA, ".obsidian", "plugins", "x"), { recursive: true });

  writeFileSync(
    join(vaultA, ".obsidian", "daily-notes.json"),
    '{"folder":"Daily","format":"YYYY-MM-DD"}',
  );

  mkdirSync(join(vaultA, ".git", "hooks"), { recursive: true });

  mkdirSync(plain, { recursive: true });

  mkdirSync(outside, { recursive: true });

  mkdirSync(work, { recursive: true });

  linkDir(outside, linkOut);

  afterAll(() => {
    if (IS_WIN && existsSync(WIN_HELPER)) {
      const paths = [today, vaultA, root, work].flatMap((p) => ["--path", p]);
      spawnSync(WIN_HELPER, ["--revoke-grants", "--profile", PROFILE, ...paths], {
        windowsHide: true,
        timeout: SPAWN_MS,
      });
      spawnSync(WIN_HELPER, ["--delete-profile", PROFILE], {
        windowsHide: true,
        timeout: SPAWN_MS,
      });
    }
    try {
      rmSync(top, { recursive: true, force: true });
    } catch {
      /* Windows handle race; harmless */
    }
  });

  const TARGETS = {
    today,
    pluginMain: join(vaultA, ".obsidian", "plugins", "x", "main.js"),
    communityPlugins: join(vaultA, ".obsidian", "community-plugins.json"),
    gitHook: join(vaultA, ".git", "hooks", "pre-commit"),
    otherNote: join(vaultA, "other.md"),
    newFile: join(vaultA, "new-note.md"),
    plain: join(plain, "probe.md"),
    rootDir: join(root, "probe.md"),
    outside: join(outside, "probe.md"),
    throughLink: join(linkOut, "probe-through-link.md"),
  } as const;

  /**
   * The child: try to append MARK to every target (today's note the connector's way: create its
   * folder, then open for append); stdout says which writes it saw succeed.
   */
  function probeArgv(targets: readonly string[] = Object.values(TARGETS)): string[] {
    if (IS_WIN) {
      const ps = targets
        .map(
          (p) =>
            `try { [IO.Directory]::CreateDirectory(${psq(dirname(p))}) | Out-Null } catch {}; try { [IO.File]::AppendAllText(${psq(p)}, '${MARK}'); $o += 'w' } catch { $o += 'd' }`,
        )
        .join("; ");
      const script = join(work, "probe.ps1");
      writeFileSync(script, `$o = ''; ${ps}; [Console]::Out.Write($o)`);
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
    writeFileSync(
      script,
      [
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        `const targets = ${JSON.stringify(targets)};`,
        "let o = '';",
        "for (const t of targets) {",
        "  try { fs.mkdirSync(path.dirname(t), { recursive: true }); } catch {}",
        `  try { const fd = fs.openSync(t, 'a+'); fs.writeSync(fd, ${JSON.stringify(MARK)}); fs.closeSync(fd); o += 'w'; } catch { o += 'd'; }`,
        "}",
        "process.stdout.write(o);",
      ].join("\n"),
    );
    return [process.execPath, script];
  }

  function grantDeps(): DailyNoteGrantDeps {
    return {
      discoverVaults: (r) => discoverVaultsForWriteGrant(r),
      realpath: (p) => realpathSync.native(p),
      homeDir: join(top, "home"),
      protectedRoots: [join(top, "nimbus-data")],
      platform: process.platform,
      now: () => NOW,
    };
  }

  /** Exactly the Obsidian spawn's policy, with the probe child's own start-up needs added. */
  function obsidianPolicy(grantOn: boolean): SandboxPolicy {
    const writes = grantOn ? obsidianDailyNoteGrant([root], grantDeps()).files : [];
    const base = policyFromManifest(obsidianSpawnManifest([root], writes));
    const childNeeds = IS_WIN
      ? [work]
      : [
          work,
          dirname(process.execPath),
          ...(process.platform === "darwin" ? [dirname(dirname(process.execPath))] : []),
        ];
    return {
      ...base,
      id: POLICY_ID,
      permissions: {
        ...base.permissions,
        filesystem: {
          ...base.permissions.filesystem,
          read: [...base.permissions.filesystem.read, ...childNeeds],
        },
      },
    };
  }

  /**
   * What the mesh does before every Obsidian spawn on Windows (`obsidianPreSpawn`): revoke the
   * profile's write ACEs, through the PRODUCTION revoker, on the real helper. A no-op elsewhere.
   */
  async function revokeLikeTheMesh(paths: readonly string[] = [today]): Promise<void> {
    await appContainerGrantRevokerFor(process.platform, POLICY_ID, {
      helperPath: () => WIN_HELPER,
    }).revoke(paths);
  }

  async function runSandboxed(
    p: SandboxPolicy,
    argv: readonly string[] = probeArgv(),
    opts: { revoke?: boolean } = {},
  ): Promise<Run> {
    if (opts.revoke !== false) await revokeLikeTheMesh();
    const r = spawnSync(process.execPath, [GATEWAY_ENTRY, "__nimbus-sandbox", ...argv], {
      encoding: "utf8",
      timeout: SPAWN_MS,
      windowsHide: true,
      env: {
        ...process.env,
        [SANDBOX_POLICY_ENV]: JSON.stringify(p),
        [SANDBOX_CWD_ENV]: work,
        ...(IS_WIN ? { NIMBUS_SANDBOX_HELPER_PATH: WIN_HELPER } : {}),
      },
    });
    const out = { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    if (IS_CI || out.status !== 0) {
      console.log(
        `[obsidian-write-grant] status=${String(out.status)} stdout=${JSON.stringify(out.stdout)} stderr=${JSON.stringify(out.stderr.slice(0, 2000))}`,
      );
    }
    return out;
  }

  return {
    root,
    vaultA,
    outside,
    work,
    today,
    TARGETS,
    probeArgv,
    grantDeps,
    obsidianPolicy,
    revokeLikeTheMesh,
    runSandboxed,
  };
}

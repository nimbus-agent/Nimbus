import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  canonicalPath,
  canonicalPolicyPaths,
  declaredWriteDirs,
  declaredWriteFiles,
} from "./canonical-path.ts";
import { endGroupWithChild } from "./process-group.ts";
import { declaredNetworkPorts, type SandboxPolicy } from "./sandbox-policy.ts";
import type { SandboxRunner, SandboxSpawnOptions } from "./sandbox-runner.ts";

interface SbplOpts {
  cwd: string;
  tmpdir: string;
  policy: SandboxPolicy;
  /**
   * The write paths that are FILES (the Obsidian daily-note grant, I15). Each is granted as
   * `(literal ...)`, so a file grant can never become a grant on anything beneath its name;
   * every other write path stays a `(subpath ...)`.
   */
  writeFiles?: ReadonlySet<string>;
  /**
   * The write paths the gateway DECLARED directories (a user MCP server's write grant, I15). Each
   * stays a `(subpath ...)` in the write block, and the directory ITSELF may not be unlinked or
   * renamed away: `subpath` matches the directory as well as what is beneath it.
   */
  writeDirs?: ReadonlySet<string>;
}

/**
 * The write paths the gateway DECLARED single files (`canonicalWriteFiles`), and only those: the kind
 * is never guessed from what is on disk at spawn, where a folder or a deleted file would turn a file
 * grant into a `subpath` one. A declared path that is not in the write list is not granted at all.
 */
export function writeFilesOf(policy: SandboxPolicy): ReadonlySet<string> {
  // Fails closed: a declared file missing from the write list refuses the spawn (it throws).
  return declaredWriteFiles(policy);
}

/**
 * The per-user DARWIN cache directory, `/private/var/folders/<hash>/<hash>/C`.
 *
 * A bisect over the macOS profile named `/private/var` as the ONE required read outside the
 * system tree -- denying it from an otherwise-total grant was the single change that broke a
 * working child, while denying /usr, /System, /dev, /Users, /Library, /bin, /opt, /private/tmp
 * and /private/etc each changed nothing.
 *
 * It cannot be granted as a subpath. `/private/var/folders/<hash>/<hash>/T` is the per-user TEMP
 * directory, which is where this suite puts the file the "refuses a path the policy does not
 * grant" test expects to be DENIED -- and, in production, where a caller's own scratch data
 * lives. Granting `/private/var` would make that test pass while proving nothing.
 *
 * `C` is the sibling of `T` and holds the runtime's cache, not user data. `os.tmpdir()` returns
 * the `T` leaf, so the container is its parent and `C` sits beside it. Derived rather than
 * hardcoded because the hash pair is per-user and per-boot.
 */
function darwinUserCacheDir(): string {
  return join(dirname(canonicalPath(tmpdir())), "C");
}

/**
 * Every ancestor directory of `p`, as SBPL `(literal ...)` grants.
 *
 * `(literal "/a/b")` permits opening THAT directory and nothing inside it; `(subpath "/a/b")`
 * permits the whole tree. The distinction is the entire point here. Resolving a path requires
 * traversing its ancestors, and a runtime that opens its own cwd or temp directory needs
 * `file-read-data` on the directory itself — which `file-read-metadata` does not cover, since
 * that is `stat`, not `open`.
 *
 * A bisect named `/private/var` as the one required read outside the system tree, and granting
 * `db`, `select`, `run` and the per-user cache dir did not close it. The remaining candidate is
 * the ancestor chain of the temp directory itself — which cannot be granted as a subpath, because
 * `/private/var/folders/<hash>/<hash>/T` holds every process's scratch data, and in this repo's
 * own suite the file that "refuses a path the policy does not grant" expects to be DENIED.
 * Literals give the traversal without the tree.
 */
function ancestorLiterals(p: string): string[] {
  const out: string[] = [];
  let cur = dirname(p);
  while (cur !== dirname(cur)) {
    out.push(cur);
    cur = dirname(cur);
  }
  out.push("/");
  return out;
}

export function generateSbplProfile(opts: SbplOpts): string {
  const ports = declaredNetworkPorts(opts.policy.permissions.network);
  const fsRead = opts.policy.permissions.filesystem.read;
  const fsWrite = opts.policy.permissions.filesystem.write;

  const lines: string[] = [
    "(version 1)",
    "(deny default)",
    "(allow process-fork process-exec)",
    "(allow signal (target self))",
    "(allow mach-lookup)",
    "(allow iokit-open)",
    // Everything from here to the `file-read*` block is what a POSIX RUNTIME needs merely to
    // reach `main()`. It is not policy — the policy is the `fsRead`/`fsWrite`/`ports` entries
    // below, which are still exactly what the extension declared.
    //
    // This profile had never launched a process. `darwin.test.ts` asserts on the generated TEXT
    // and never spawns; the one suite that does a real spawn could not reach macOS, because the
    // job's earlier unit step failed first and skipped it. So the grants below were written by
    // inspection and never executed: the first real spawn aborted with SIGABRT and an empty
    // stderr, which is what a runtime looks like when it dies before it can open a stream.
    //
    // A previous attempt added `sysctl-read` and the `/dev` literals alone, saw the next run fail
    // identically, and reverted them rather than leave an unproven widening in place. That was the
    // right call and the conclusion drawn from it — "these are not it" — was too strong: they were
    // demonstrably not SUFFICIENT, which says nothing about whether they are NECESSARY. The set
    // below is the full startup set rather than one guess at a time, with a reason on each, so
    // whatever is unnecessary can be identified and removed against a green baseline instead of a
    // red one.
    //
    // `file-read-metadata` unscoped is the one that carries the most weight and the least risk:
    // dyld and libc `stat()` every ANCESTOR of a path they open, so a grant on a leaf still fails
    // when `/Users` or `/private/var/folders` cannot be stat-ed. It exposes existence and mode —
    // never content, which stays governed by the `file-read*` block below.
    "(allow file-read-metadata)",
    // `hw.ncpu`, `hw.memsize`, `kern.osversion` — read during allocator and thread-pool setup,
    // before any user code runs.
    "(allow sysctl-read)",
    // `proc_pidinfo` against itself; denied, this aborts rather than degrades.
    "(allow process-info* (target self))",
    // JSC seeds its RNG from `/dev/urandom` at init. `/dev/null` needs write, not just read —
    // it is the redirect target for a closed stdio slot.
    '(allow file-read* (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))',
    '(allow file-write-data (literal "/dev/null"))',
    "(allow file-read*",
    `  (subpath "${opts.cwd}")`,
    `  (subpath "${opts.tmpdir}")`,
    `  (subpath "/usr/lib")`,
    `  (subpath "/usr/bin")`,
    `  (subpath "/System")`,
    `  (subpath "/private/etc")`,
    // Symmetry with `/usr/bin`, which was already granted: system executables live in both, and
    // a child resolved out of `/bin` was unreachable while the identical one in `/usr/bin` was not.
    `  (subpath "/bin")`,
    // dyld closures on the macOS versions that keep them outside `/System` — subsumed by the
    // `/private/var/db` grant below, kept here as the reason that grant is not merely incidental.
    // `/private/var` is the one required read outside the system tree, and it is granted PIECEWISE
    // for the reason `darwinUserCacheDir` documents: its `folders/<hash>/<hash>/T` leaf is the
    // per-user temp directory, and granting the parent would hand an extension every other
    // process's scratch data — including, in this repo's own suite, the file a test expects to be
    // refused. These carry runtime and system state instead.
    `  (subpath "/private/var/db")`,
    `  (subpath "/private/var/select")`,
    `  (subpath "/private/var/run")`,
    `  (subpath "${darwinUserCacheDir()}")`,
    // The ancestor chain of the cwd and of the sandbox scratch dir, as LITERALS. Opening a
    // directory needs read-data on that directory; `file-read-metadata` above only covers `stat`.
    // Literals grant the traversal and nothing below it, so the per-user temp tree stays closed.
    ...[...new Set([...ancestorLiterals(opts.cwd), ...ancestorLiterals(opts.tmpdir)])].map(
      (p) => `  (literal "${p}")`,
    ),
    // `zoneinfo` and ICU data — read by any runtime that can format a date.
    `  (subpath "/usr/share")`,
    // The rest of the SYSTEM tree, and the reason it is broad. The Linux runner binds `/usr`,
    // `/etc`, `/lib`, `/lib64` and `/dev` WHOLESALE (`buildBwrapArgv`); macOS was granting a
    // hand-picked subset of the same territory and denying the remainder, which is not a
    // stricter policy so much as an inconsistent one. A bisect showed no SINGLE added path fixes
    // the startup abort while `(subpath "/")` does — the child needs several of these at once,
    // which is exactly what an additive search cannot report.
    //
    // What stays narrow is the part that carries user data: `/private/var` is granted only as
    // the `db` / `select` / `run` pieces, the derived per-user cache dir, the sandbox scratch
    // dir, and the ancestor chain as LITERALS — never as a subpath, so `folders/<hash>/<hash>/T`
    // stays closed. `/Users` is reachable only through the policy paths an extension declared.
    // Those two are what the "refuses a path the policy does not grant" test actually exercises,
    // and granting either broadly would make it vacuous.
    `  (subpath "/Library")`,
    `  (subpath "/dev")`,
    `  (subpath "/sbin")`,
    `  (subpath "/opt")`,
    ...fsRead.map((p) => `  (subpath "${p}")`),
    ")",
    "(allow file-write*",
    `  (subpath "${opts.cwd}")`,
    `  (subpath "${opts.tmpdir}")`,
    ...fsWrite.filter((p) => opts.writeFiles?.has(p) !== true).map((p) => `  (subpath "${p}")`),
    ")",
    // A FILE grant (the Obsidian daily note, I15) is `file-write-data` on the literal ONLY: the
    // bytes of that one existing file. Not `file-write*`, which also allows unlink, create and
    // rename at the path: a child could then unlink the note, hard-link a plugin's `main.js` (it
    // only needs to read it) to the note's name and write the plugin through it. The gateway
    // creates the file before the spawn, so an append only OPENS it (`O_CREAT` on an existing file
    // creates nothing) and writes: no `file-write-create`, `-unlink`, `-mode`, `-times`, `-flags`,
    // `-owner`, `-setugid` or `-xattr` is needed, and none is granted.
    ...fsWrite
      .filter((p) => opts.writeFiles?.has(p) === true)
      .map((p) => `(allow file-write-data (literal "${p}"))`),
    // A declared DIRECTORY (I15, AD5b): the child writes beneath it, but may not remove or rename
    // the directory itself. After the allow block, because the last matching rule decides.
    ...fsWrite
      .filter((p) => opts.writeDirs?.has(p) === true)
      .map((p) => `(deny file-write-unlink (literal "${p}"))`),
  ];
  // PORTS ONLY: a declared entry opens its TCP port to every host, so here a connector's list limits
  // ports and not hosts. The address in an SBPL `remote` filter is `*` or `localhost` and a port, with
  // no way to name a host. The rule this replaces, `(remote tcp "*:443" (host "api.github.com"))`,
  // made `sandbox-exec` exit 65 with "unbound variable: host", so from 2026-05-16 until this rule no
  // child with a declared network could start on macOS; the only test checked the generated text.
  //
  // Only a validated number reaches the profile, never a host, so a stored value cannot inject here.
  //
  // An entry naming `localhost` or a loopback literal gets the same rule: `*` is every remote address,
  // loopback included, so a second `localhost` rule would add nothing. "sandbox-exec: ports only, for
  // real" in `sandbox-wrapper-spawn.darwin-ports.test.ts` holds this under a real `sandbox-exec`.
  //
  // Per-host filtering on macOS is a later project (docs/sandbox.md#platform-asymmetry).
  if (ports.length > 0) {
    lines.push(
      ...ports.map((port) => `(allow network-outbound (remote tcp "*:${port}"))`),
      `(allow network-outbound (remote udp "*:53"))`,
      // getaddrinfo asks mDNSResponder over this socket, not UDP 53. Measured on the CI runner: with
      // no such rule every lookup is ENOTFOUND, and with it a real fetch gets its 200.
      `(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))`,
    );
  }
  return lines.join("\n");
}

export function createDarwinSandboxRunner(): SandboxRunner {
  return {
    platform: "darwin",
    spawn(cmd: string, args: string[], opts: SandboxSpawnOptions): ChildProcess {
      // `/var` is a symlink to `/private/var`, so `mkdtempSync(tmpdir())` hands back a path the
      // kernel never sees. An SBPL `(subpath "/var/folders/…")` grant therefore matches nothing,
      // and the child is denied the scratch directory its own profile grants it. Canonicalise
      // the cwd and every policy path for the same reason. See canonical-path.ts.
      const sandboxDir = canonicalPath(mkdtempSync(join(tmpdir(), "nimbus-sandbox-")));
      const cwd = canonicalPath(opts.cwd);
      const profilePath = join(sandboxDir, "profile.sb");
      const policy = canonicalPolicyPaths(opts.policy);
      const profile = generateSbplProfile({
        cwd,
        tmpdir: sandboxDir,
        policy,
        writeFiles: writeFilesOf(policy),
        writeDirs: declaredWriteDirs(policy),
      });
      writeFileSync(profilePath, profile);
      // Absolute path to the SIP-protected system binary — never resolve via
      // PATH, which could be attacker-influenced (Sonar S4036 hardening).
      // windows-console-ok: `sandbox/darwin.ts` runs only on macOS.
      const child = spawn("/usr/bin/sandbox-exec", ["-f", profilePath, cmd, ...args], {
        // TMPDIR is redirected into `sandboxDir`, which the profile already grants read AND
        // write. A runtime writes to its temp directory during startup, and on macOS that is
        // the per-user `/private/var/folders/<hash>/T` -- a tree this profile deliberately does
        // not grant, since it holds every other application's scratch files too. Granting it
        // would be the obvious fix and the wrong one; pointing the child at a directory it may
        // already use is strictly tighter, and matches what the Linux runner gets for free from
        // its private tmpfs `/tmp` bind.
        //
        // All three spellings, because which one is honoured is libc- and runtime-dependent and
        // leaving one pointing at the denied tree defeats the other two.
        env: { ...opts.env, TMPDIR: sandboxDir, TMP: sandboxDir, TEMP: sandboxDir },
        // The CANONICAL cwd, matching what the profile granted. Spawning into `opts.cwd` here
        // while granting `cwd` above would reintroduce the mismatch this whole change removes.
        cwd,
        stdio: opts.stdio,
        // Leader of its own process group: nothing on macOS ends what a child started, so that is
        // done through the group.
        detached: true,
      });
      endGroupWithChild(child, () => {
        try {
          rmSync(sandboxDir, { recursive: true, force: true });
        } catch {
          // A process of the group was still writing as it was killed; the folder is only scratch.
        }
      });
      return child;
    },
    isFullyActive: () => true,
    // Nothing is missing, so `isFullyActive` stays true and no gate refuses. This is the accepted
    // limit of the mechanism, reported the way Windows reports its own.
    degradedReason: () =>
      "macOS: a declared network entry opens its TCP port to every host, so the list limits ports, not hosts; see docs/sandbox.md#platform-asymmetry",
    networkScope: () => "per_port",
    // `sandbox-exec` ships with the OS and the SBPL profile is generated per policy, so there is
    // no optional component that could be missing. A policy naming hosts is not enforced exactly,
    // but like Windows that is the documented asymmetry, not a reason to refuse: `degradedReason`
    // reports it, and a no-network policy is exact either way.
    canConfine: () => null,
  };
}

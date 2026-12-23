import { type ChildProcess, type StdioOptions, spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { scrubbedPino } from "../gateway-log-file.ts";

import {
  assertDeclaredWriteGrantsUnchanged,
  declaredWriteDirs,
  declaredWriteFiles,
} from "./canonical-path.ts";
import { assertHiddenPathsStayHidden } from "./hidden-paths.ts";
import {
  buildBwrapArgv,
  decideNetworkMode,
  type ForwarderSpawn,
  forwarderInnerArgv,
  type NetworkMode,
  ownExecutableBind,
  resolverFileToBind,
} from "./linux/bwrap-argv.ts";
import { createStartProbe, START_PROBE_NOT_RUN, type StartProbe } from "./linux/start-state.ts";
import {
  type ForwarderSessionOpts,
  forwarderPathRefusal,
  openForwarderSession,
  renderHostsFile,
  resolvConfTarget,
} from "./linux-forwarder.ts";
import {
  HELPER_NOT_FOUND_REASON,
  helperOverrideRefusal,
  resolveHelperPath,
} from "./linux-helper-path.ts";
import { planForwardEntries } from "./net-forward-host.ts";
import type { NetworkObserver } from "./network-observation-writer.ts";
import { declaresNetwork, type SandboxPolicy } from "./sandbox-policy.ts";
import type { SandboxRunner, SandboxSpawnOptions } from "./sandbox-runner.ts";
import { buildDefaultSeccompFilter, buildIacSeccompFilter } from "./seccomp-filter.ts";

export {
  buildBwrapArgv,
  buildForwarderInnerFlags,
  decideNetworkMode,
  forwarderInnerArgv,
  type NetworkMode,
  ownExecutableBind,
  resolverFileToBind,
} from "./linux/bwrap-argv.ts";

interface HelperState {
  available: boolean;
  reason: string | null;
}

const HELPER_PATH = resolveHelperPath(process.execPath, process.env, existsSync);
/** Set when the operator named a helper that is not there: a refusal, never a fallback. */
const HELPER_OVERRIDE_REFUSAL = helperOverrideRefusal(process.env, existsSync);

// MUST log to STDERR: this module also runs inside sandbox-wrapper.ts, whose stdout IS the
// connector's MCP stdio channel — any stdout line corrupts the JSON-RPC stream and the client
// drops the connection (found by the chatops e2e: the "degraded mode" warn killed every spawn).
const log = scrubbedPino(
  {
    name: "sandbox-linux",
    level: process.env["NIMBUS_LOG_LEVEL"] ?? "warn",
  },
  pino.destination(2),
);

/**
 * Where `bwrap` is looked for, and why it is not looked up on `PATH`.
 *
 * Distinct from the helper probe below: `bwrap` IS the confinement on Linux, while the helper only
 * adds per-host network filtering — so a missing helper degrades one feature, while a missing or
 * substituted `bwrap` means no confinement at all.
 *
 * Both the probe and the real spawn use the SAME resolved absolute path, and it is resolved once at
 * construction. That gives three things: `canConfine` can answer BEFORE the owner is asked to
 * approve (without it a no-network policy reported "confinable", the owner approved, and only then
 * did the spawn fail); nothing can substitute the sandbox binary by prepending a writable directory
 * to `PATH`; and the binary that was checked is the binary that runs.
 *
 * The candidates are fixed, non-writable locations, plus an explicit override for unusual prefixes
 * (Nix, a source build, a container image) — deliberately not a `PATH` scan, which would put the
 * choice back in the hands of whatever can write to a directory on it.
 */
const BWRAP_CANDIDATES = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"] as const;

function resolveBwrapPath(): string | null {
  const override = process.env["NIMBUS_BWRAP_PATH"];
  if (override !== undefined && override !== "") {
    return existsSync(override) ? override : null;
  }
  return BWRAP_CANDIDATES.find((p) => existsSync(p)) ?? null;
}

const BWRAP_START_PROBE_TIMEOUT_MS = 5000;

/**
 * The namespaces every spawn asks for. `--version` passes on a machine where bwrap cannot create
 * them: Ubuntu 23.10 and later deny it through `kernel.apparmor_restrict_unprivileged_userns`
 * unless an AppArmor profile allows it, and then `canConfine` said yes, the owner approved, and
 * only the spawn failed.
 */
const BWRAP_START_PROBE_ARGV = [
  "--unshare-user",
  "--unshare-net",
  "--new-session",
  "--ro-bind",
  "/usr",
  "/usr",
  "--ro-bind",
  "/lib",
  "/lib",
  "--ro-bind-try",
  "/lib64",
  "/lib64",
  "--proc",
  "/proc",
  "--dev",
  "/dev",
  "/usr/bin/true",
] as const;

export function probeBwrap(
  bwrapPath: string | null,
  run: typeof spawnSync = spawnSync,
): string | null {
  if (bwrapPath === null) {
    return `bwrap not found at ${BWRAP_CANDIDATES.join(", ")} (set NIMBUS_BWRAP_PATH to override)`;
  }
  // Absolute path, no shell: nothing to inject into and nothing for PATH to redirect.
  // windows-console-ok: `sandbox/linux.ts` runs only on Linux, where the flag is ignored.
  const version = run(bwrapPath, ["--version"], { encoding: "utf8" });
  if (version.error !== undefined || version.status !== 0) {
    return `bwrap at ${bwrapPath} is not executable`;
  }
  // windows-console-ok: Linux-only module.
  const start = run(bwrapPath, [...BWRAP_START_PROBE_ARGV], {
    encoding: "utf8",
    timeout: BWRAP_START_PROBE_TIMEOUT_MS,
  });
  if (start.error === undefined && start.status === 0) return null;
  const stderr = String(start.stderr ?? "").trim();
  const why = stderr === "" ? (start.error?.message ?? `exit ${String(start.status)}`) : stderr;
  return `bwrap at ${bwrapPath} cannot start a sandbox: ${why} (run \`nimbus doctor\` for the fix)`;
}

const HELPER_CHECK_TIMEOUT_MS = 5000;

function probeHelper(): HelperState {
  if (HELPER_OVERRIDE_REFUSAL !== null)
    return { available: false, reason: HELPER_OVERRIDE_REFUSAL };
  if (HELPER_PATH === null) {
    return { available: false, reason: HELPER_NOT_FOUND_REASON };
  }
  try {
    // windows-console-ok: Linux-only module.
    const result = spawnSync(HELPER_PATH, ["--check"], {
      encoding: "utf8",
      timeout: HELPER_CHECK_TIMEOUT_MS,
    });
    if (result.status === 0 && result.stdout.trim() === "OK") {
      return { available: true, reason: null };
    }
    const stderr = (result.stderr ?? "").trim();
    const said = stderr === "" ? (result.error?.message ?? "<no stderr>") : stderr;
    return { available: false, reason: `nimbus-sandbox-helper --check failed: ${said}` };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      available: false,
      reason: `nimbus-sandbox-helper probe failed: ${msg}`,
    };
  }
}

function buildStdioWithSeccomp(
  callerStdio: SandboxSpawnOptions["stdio"],
  fd: number,
): StdioOptions {
  if (Array.isArray(callerStdio)) {
    const base: unknown[] = callerStdio.slice(0, 3);
    while (base.length < 3) base.push("pipe");
    return [base[0], base[1], base[2], fd] as StdioOptions;
  }
  if (typeof callerStdio === "string") {
    return [callerStdio, callerStdio, callerStdio, fd] as StdioOptions;
  }
  return ["pipe", "pipe", "pipe", fd] as StdioOptions;
}

function wildcardRefusal(policy: SandboxPolicy): string | null {
  const hasWildcards = (policy.firstPartyWildcardHosts?.length ?? 0) > 0;
  return hasWildcards && policy.firstPartyPolicy !== true
    ? "a policy with wildcard hosts must be a first-party policy"
    : null;
}

/** Why this network policy cannot run behind the forwarder whatever the machine can do, or null. */
function forwarderPolicyRefusal(policy: SandboxPolicy): string | null {
  try {
    // The same two steps a spawn takes, so this cannot pass what the spawn refuses.
    renderHostsFile(planForwardEntries(policy));
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  return forwarderPathRefusal(policy);
}

function spawnWithSeccomp(
  seccompPath: string,
  command: string,
  args: string[],
  opts: SandboxSpawnOptions,
): ChildProcess {
  const seccompFd = openSync(seccompPath, "r");
  try {
    const stdio = buildStdioWithSeccomp(opts.stdio, seccompFd);
    // windows-console-ok: Linux-only module.
    return spawn(command, args, { env: opts.env, stdio });
  } finally {
    try {
      closeSync(seccompFd);
    } catch {
      /* ignore */
    }
  }
}

/**
 * The forwarder's two observation seams, fed to the spawn's observer. A closed relay's entry always
 * carries the name it resolved (a pool slot's too); a null is skipped rather than guessed.
 */
export function observerHooks(
  observer: NetworkObserver | undefined,
): Pick<ForwarderSessionOpts, "onConnectionClosed" | "onRefusedName"> {
  if (observer === undefined) return {};
  return {
    onConnectionClosed: (e) => {
      if (e.host !== null) observer.used(e.host, e.port);
    },
    onRefusedName: (name) => observer.refused(name),
  };
}

/** The per-host path. Any step that throws refuses the spawn, and leaves nothing behind. */
function spawnBehindForwarder(
  paths: ForwarderSpawn,
  cmd: string,
  args: string[],
  opts: SandboxSpawnOptions,
): ChildProcess {
  const target = resolvConfTarget();
  const session = openForwarderSession({
    policy: opts.policy,
    cwd: opts.cwd,
    helperPath: paths.helperPath,
    entries: planForwardEntries(opts.policy),
    resolvConfTarget: target,
    innerArgv: forwarderInnerArgv(paths, opts.policy, opts.cwd, cmd, args, target),
    ...observerHooks(opts.observer),
  });
  try {
    const child = spawnWithSeccomp(paths.seccompPath, paths.bwrapPath, session.argv, opts);
    child.once("exit", session.close);
    child.once("error", session.close);
    // Observed only once the child has really started behind the open session: the one place a
    // spawn's network is reported, so the only place that may say it is.
    const observer = opts.observer;
    if (observer !== undefined) child.once("spawn", () => observer.markObserved());
    return child;
  } catch (e) {
    session.close();
    throw e;
  }
}

let sharedSeccompPath: string | null = null;
let sharedIacSeccompPath: string | null = null;

/**
 * One file per process: the program never changes, so a runner per caller gains nothing, and each
 * left a `nimbus-sandbox-*` directory behind for good. Goes when the process does, on the same paths
 * as the forwarder's directory: `process.exit`, which the wrapper's signal handlers call too.
 */
function seccompFile(): string {
  if (sharedSeccompPath !== null) return sharedSeccompPath;
  const dir = mkdtempSync(join(tmpdir(), "nimbus-sandbox-"));
  const path = join(dir, "seccomp.bpf");
  writeFileSync(path, buildDefaultSeccompFilter(), { mode: 0o600 });
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  sharedSeccompPath = path;
  return path;
}

/**
 * The iac profiles' program (`pidfd_send_signal` answers ENOSYS, OR-D2-5), written once per process
 * beside the default one. Chosen per spawn by `policy.iacProfile`, which only `wrapIacServerSpec`
 * sets; no other policy ever reads this file.
 */
function iacSeccompFile(): string {
  if (sharedIacSeccompPath !== null) return sharedIacSeccompPath;
  const dir = mkdtempSync(join(tmpdir(), "nimbus-sandbox-"));
  const path = join(dir, "seccomp-iac.bpf");
  writeFileSync(path, buildIacSeccompFilter(), { mode: 0o600 });
  process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  sharedIacSeccompPath = path;
  return path;
}

export type LinuxSandboxRunnerOptions = {
  /** Overrides the start probe's bound, for tests. */
  startProbeTimeoutMs?: number;
  /** Overrides which file counts as this executable, for tests. */
  ownExecutable?: string;
};

export type LinuxSandboxRunner = SandboxRunner & {
  /**
   * The forwarder's one real start. Until it has run, a network policy is refused by `canConfine`,
   * since no check has shown this machine can start one. Runs once however often it is called,
   * except that a start that merely timed out is asked again, see `reprobeAfterTimeout`.
   */
  probeForwarderStart(): Promise<void>;
};

/** Phase 1 of a spawn: every refusal that holds whatever the mode, before anything is chosen. */
function assertSpawnable(
  bwrapPath: string | null,
  bwrapMissing: string | null,
  policy: SandboxPolicy,
): asserts bwrapPath is string {
  // Fail closed rather than falling back to a bare `"bwrap"`, which would reintroduce the PATH
  // lookup this resolution exists to remove -- and would spawn UNCONFINED-ish through whatever
  // PATH found, at the one point where being wrong means no sandbox. The exec gate never gets
  // here (canConfine refuses first); a connector spawn can, and should stop too.
  if (bwrapPath === null) {
    throw new Error(`refusing to spawn: ${bwrapMissing ?? "bwrap unavailable"}`);
  }
  const refusal = wildcardRefusal(policy);
  if (refusal !== null) throw new Error(`refusing to spawn: ${refusal}`);
  // A helper the operator named that is not there is not "no helper": the fallback would hand
  // the child the whole network, which is what asking for a specific helper was meant to stop.
  if (declaresNetwork(policy) && HELPER_OVERRIDE_REFUSAL !== null) {
    throw new Error(`refusing to spawn: ${HELPER_OVERRIDE_REFUSAL}`);
  }
}

/** A helper that is there but fails its check, or a start the probe saw fail, refuses the spawn. */
function assertForwarderReady(helper: HelperState, probe: StartProbe): void {
  probe.reprobeAfterTimeout();
  const startFailure = probe.failure();
  const failure = helper.reason ?? (startFailure === START_PROBE_NOT_RUN ? null : startFailure);
  if (failure !== null) throw new Error(`refusing to spawn: ${failure}`);
}

/** The no-net and fallback modes: plain `bwrap`, with no forwarder in front of it. */
function spawnWithoutForwarder(
  paths: { bwrapPath: string; seccompPath: string; ownExecutable: string },
  mode: NetworkMode,
  cmd: string,
  args: string[],
  opts: SandboxSpawnOptions,
): ChildProcess {
  const bwrapArgv = buildBwrapArgv(opts.policy, {
    mode,
    cwd: opts.cwd,
    resolverFile: resolverFileToBind(),
  });
  bwrapArgv.push(...ownExecutableBind(cmd, paths.ownExecutable), "--seccomp", "3", cmd, ...args);
  return spawnWithSeccomp(paths.seccompPath, paths.bwrapPath, bwrapArgv, opts);
}

type CanConfineContext = {
  bwrapMissing: string | null;
  helper: HelperState;
  probe: StartProbe;
};

function canConfineOnLinux(ctx: CanConfineContext, policy: SandboxPolicy): string | null {
  // bwrap first: without it NOTHING is confinable here, network-bearing or not.
  if (ctx.bwrapMissing !== null) return ctx.bwrapMissing;
  // The helper is needed ONLY for per-host network filtering. With no declared network the
  // runner passes `--unshare-net`, giving the child its own network namespace — no helper
  // involved — while bwrap's filesystem binds and the seccomp filter apply regardless. So a
  // no-network policy is fully confined on a box with no helper at all, which is the common
  // case: CI installs bubblewrap, not the helper.
  if (!declaresNetwork(policy)) return null;
  const refusal = wildcardRefusal(policy);
  if (refusal !== null) return refusal;
  if (!ctx.helper.available) return ctx.helper.reason;
  ctx.probe.reprobeAfterTimeout();
  return forwarderPolicyRefusal(policy) ?? ctx.probe.failure();
}

export function createLinuxSandboxRunner(
  options: LinuxSandboxRunnerOptions = {},
): LinuxSandboxRunner {
  const seccompPath = seccompFile();
  const ownExecutable = options.ownExecutable ?? process.execPath;

  const bwrapPath = resolveBwrapPath();
  const bwrapMissing = probeBwrap(bwrapPath);
  const helper = probeHelper();
  if (!helper.available) {
    log.warn({ helper: helper.reason }, "sandbox: degraded mode (no per-host network gating)");
  }
  const probe = createStartProbe({
    bwrapPath,
    helperPath: HELPER_PATH,
    helperAvailable: helper.available,
    seccompPath,
    timeoutMs: options.startProbeTimeoutMs,
  });

  return {
    platform: "linux",
    spawn(cmd: string, args: string[], opts: SandboxSpawnOptions): ChildProcess {
      // For the children the gateway confines itself; a mesh child was checked before its wrapper.
      assertHiddenPathsStayHidden(opts.policy, opts.cwd);
      assertSpawnable(bwrapPath, bwrapMissing, opts.policy);
      // bwrap binds the policy's paths as given, so nothing here canonicalises them. A write path
      // the gateway canonicalised or declared must still be that path (the check the macOS and
      // Windows runners make inside `canonicalPolicyPaths`); a swapped-in link refuses the spawn.
      assertDeclaredWriteGrantsUnchanged(opts.policy);
      // The same declarations the macOS and Windows runners check: a declared file or directory
      // must be in the write list, and never both. Each THROWS, so the spawn is refused.
      declaredWriteFiles(opts.policy);
      declaredWriteDirs(opts.policy);
      // Only a helper that is not there at all takes the documented fallback.
      const mode = decideNetworkMode(opts.policy, { helperAvailable: HELPER_PATH !== null });
      // OR-D2-5: only an iac profile (`iacProfile`, set by `wrapIacServerSpec` alone) gets the
      // program that answers `pidfd_send_signal` with ENOSYS; every other policy keeps the kill.
      const programPath = opts.policy.iacProfile === true ? iacSeccompFile() : seccompPath;
      if (mode === "per-host" && HELPER_PATH !== null) {
        assertForwarderReady(helper, probe);
        return spawnBehindForwarder(
          { bwrapPath, helperPath: HELPER_PATH, seccompPath: programPath, ownExecutable },
          cmd,
          args,
          opts,
        );
      }
      return spawnWithoutForwarder(
        { bwrapPath, seccompPath: programPath, ownExecutable },
        mode,
        cmd,
        args,
        opts,
      );
    },
    probeForwarderStart(): Promise<void> {
      return probe.ensureRun();
    },
    isFullyActive(): boolean {
      probe.reprobeAfterTimeout();
      return helper.available && probe.failure() === null;
    },
    networkRefused(): boolean {
      return (
        bwrapPath === null ||
        HELPER_OVERRIDE_REFUSAL !== null ||
        (HELPER_PATH !== null && !this.isFullyActive())
      );
    },
    degradedReason(): string | null {
      return bwrapMissing ?? helper.reason ?? probe.failure();
    },
    canConfine(policy): string | null {
      return canConfineOnLinux({ bwrapMissing, helper, probe }, policy);
    },
  };
}

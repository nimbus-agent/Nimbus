// Phase 8 S5c: the one-shot, sandboxed `infracost breakdown` child behind the Terraform apply
// approval's `Cost (Infracost)` field (`[iac] cost_estimator = "infracost"`).
//
// Not a lazy-mesh `ServerSpec`: like `exec/exec-run.ts`, it spawns straight through the
// `SandboxRunner` with its own per-run policy (I15/D10), whose only network host is Infracost's
// pricing API and whose only write is the empty per-run home every runner makes of `cwd`
// (`write: []`). Order, each refusal ending the run with a reason and no egress row:
//   scrub the plan → resolve the binary → read the key → build the policy → `canConfine`
// then: sweep stale run dirs → append the egress row (I29; a failure means no spawn) → write the
// scrubbed copy → start the child (I1 env) → bound time and output → parse → remove the run dir.
// The key reaches only the child's environment, never a file, a reason, a log or the egress row.
import type { Database } from "bun:sqlite";
import type { ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { recordIacCostEgress } from "../../egress/iac-cost-egress.ts";
import { extensionProcessEnv } from "../../extensions/spawn-env.ts";
import type { PlatformPaths } from "../../platform/paths.ts";
import type { SandboxPolicy } from "../../platform/sandbox/sandbox-policy.ts";
import type { SandboxRunner } from "../../platform/sandbox/sandbox-runner.ts";
import type { VaultReader } from "../../vault/nimbus-vault.ts";
import { type InfracostResult, parseInfracostOutput, unavailable } from "../iac-infracost-parse.ts";
import { scrubPlanForPricing } from "../iac-plan-scrub.ts";
import { iacProtectedRootsFor, installReads } from "./iac-runner.ts";

export const INFRACOST_HOST = "pricing.api.infracost.io";
const POLICY_PREFIX = "com.nimbus.iac-cost.";
const KEY_NAME = "infracost.api_key";
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_KILL_GRACE_MS = 3_000;
/** Plans are capped at 4 MiB (`iac-limits.ts`); Infracost's JSON for one stays well under this. */
const DEFAULT_MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const STALE_RUN_MS = 10 * 60_000;
const SECCOMP_EXIT = 159;

export interface IacCostRunnerDeps {
  readonly db: Database;
  readonly vault: VaultReader;
  readonly sandbox: SandboxRunner;
  readonly paths: Pick<
    PlatformPaths,
    "sandboxDir" | "dataDir" | "configDir" | "extensionsDir" | "tempDir"
  >;
  readonly platform?: NodeJS.Platform;
  /** Test seam; production: `Bun.which("infracost")` then realpath. */
  readonly resolveBinary?: () => string | undefined;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly killGraceMs?: number;
  readonly maxStdoutBytes?: number;
}

export interface IacCostRunner {
  run(planJson: string): Promise<InfracostResult>;
  /** Kills every live child and refuses later runs (gateway shutdown). */
  killAll(): Promise<void>;
}

function defaultResolveBinary(): string | undefined {
  const found = Bun.which("infracost");
  if (found === null) return undefined;
  try {
    return realpathSync(found);
  } catch {
    return undefined;
  }
}

/** The child's environment additions: the key, the switches that keep it local, an empty home. */
function childEnvExtras(key: string, home: string): Record<string, string> {
  return {
    INFRACOST_API_KEY: key,
    INFRACOST_SKIP_UPDATE_CHECK: "true",
    INFRACOST_NO_COLOR: "true",
    INFRACOST_ENABLE_CLOUD: "false",
    INFRACOST_ENABLE_CLOUD_UPLOAD: "false",
    INFRACOST_ENABLE_DASHBOARD: "false",
    INFRACOST_PRICING_CACHE_DISABLED: "true",
    INFRACOST_DISABLE_ENVFILE: "true",
    HOME: home,
    XDG_CONFIG_HOME: home,
    XDG_CACHE_HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
  };
}

/** Removes run dirs older than ten minutes (a crash's leftovers). Best effort. */
function sweepStale(runRoot: string, nowMs: number): void {
  let names: string[];
  try {
    names = readdirSync(runRoot);
  } catch {
    return;
  }
  for (const name of names) {
    const dir = join(runRoot, name);
    try {
      if (nowMs - statSync(dir).mtimeMs > STALE_RUN_MS) removeRunDir(dir);
    } catch {
      // gone already, or not ours to stat
    }
  }
}

function removeRunDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // a Windows grant-release race can hold it; the next run's sweep removes it
  }
}

interface ChildOutcome {
  readonly code: number | null;
  readonly stdout: string;
  readonly failure?: "spawn" | "timeout" | "overflow";
}

interface Bounds {
  readonly timeoutMs: number;
  readonly killGraceMs: number;
  readonly maxStdoutBytes: number;
}

/** Drains the child under the time and output bounds. stderr is counted and discarded. */
function collect(child: ChildProcess, bounds: Bounds): Promise<ChildOutcome> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: ChildOutcome["failure"];
    let done = false;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const stop = (why: "timeout" | "overflow", signal: "SIGTERM" | "SIGKILL"): void => {
      if (failure !== undefined) return;
      failure = why;
      child.kill(signal);
      if (signal === "SIGTERM") {
        escalation = setTimeout(() => {
          if (!done) child.kill("SIGKILL");
        }, bounds.killGraceMs);
      }
    };
    const timer = setTimeout(() => stop("timeout", "SIGTERM"), bounds.timeoutMs);
    const finish = (code: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (escalation !== undefined) clearTimeout(escalation);
      resolve({
        code,
        stdout: Buffer.concat(chunks).toString("utf8"),
        ...(failure === undefined ? {} : { failure }),
      });
    };
    child.stdout?.on("data", (c: Buffer) => {
      if (failure !== undefined) return;
      bytes += c.length;
      if (bytes > bounds.maxStdoutBytes) stop("overflow", "SIGKILL");
      else chunks.push(c);
    });
    child.stderr?.on("data", () => {
      // drained so a full pipe never stalls the child; never read (it can echo the plan)
    });
    child.on("error", () => {
      failure ??= "spawn";
      finish(null);
    });
    child.on("close", (code: number | null) => finish(code));
  });
}

function outcomeToResult(o: ChildOutcome, platform: NodeJS.Platform): InfracostResult {
  if (o.failure === "spawn") return unavailable("Infracost could not be started");
  if (o.failure === "timeout") return unavailable("Infracost did not finish in time");
  if (o.failure === "overflow") return unavailable("Infracost's output was too large");
  if (o.code === SECCOMP_EXIT && platform === "linux") {
    return unavailable("Infracost was stopped by the Linux sandbox (seccomp)");
  }
  if (o.code === null) return unavailable("Infracost was stopped");
  if (o.code !== 0) return unavailable(`Infracost exited with code ${o.code}`);
  return parseInfracostOutput(o.stdout);
}

export function createIacCostRunner(deps: IacCostRunnerDeps): IacCostRunner {
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? Date.now;
  const resolveBinary = deps.resolveBinary ?? defaultResolveBinary;
  const bounds: Bounds = {
    timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    killGraceMs: deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
    maxStdoutBytes: deps.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES,
  };
  const runRoot = join(dirname(deps.paths.sandboxDir), "iac-cost-runs");
  const installEnv = {
    homeDir: homedir(),
    tmpDir: tmpdir(),
    protectedRoots: iacProtectedRootsFor(deps.paths, platform, process.env["XDG_RUNTIME_DIR"]),
  };
  const live = new Set<ChildProcess>();
  let stopping = false;

  const spawnAndCollect = async (
    binary: string,
    policy: SandboxPolicy,
    key: string,
    runDir: string,
  ): Promise<InfracostResult> => {
    const planFile = join(runDir, "plan", "plan.json");
    const home = join(runDir, "home");
    const args = [
      "breakdown",
      "--path",
      planFile,
      "--project-name",
      "plan",
      "--format",
      "json",
      "--no-color",
    ];
    const child = deps.sandbox.spawn(binary, args, {
      env: extensionProcessEnv(childEnvExtras(key, home)),
      policy,
      cwd: home,
      stdio: ["ignore", "pipe", "pipe"],
      // `com.nimbus.iac-cost.<runId>` is new on every run, so releasing its grants is safe.
      releaseGrantsOnExit: true,
    });
    live.add(child);
    try {
      return outcomeToResult(await collect(child, bounds), platform);
    } finally {
      live.delete(child);
    }
  };

  const inflight = new Set<Promise<InfracostResult>>();

  const runOnce = async (planJson: string): Promise<InfracostResult> => {
    if (stopping) return unavailable("the gateway is stopping");
    const scrubbed = scrubPlanForPricing(planJson);
    if (scrubbed === null) return unavailable("the plan could not be prepared for Infracost");
    const binary = resolveBinary();
    if (binary === undefined) {
      return unavailable(
        "Infracost is not installed (the infracost v0.10 CLI was not found on PATH)",
      );
    }
    const key = ((await deps.vault.get(KEY_NAME)) ?? "").trim();
    if (key === "") return unavailable("no Infracost API key (nimbus vault set infracost.api_key)");
    const runId = randomBytes(8).toString("hex");
    const runDir = join(runRoot, runId);
    const planDir = join(runDir, "plan");
    const policy: SandboxPolicy = {
      id: `${POLICY_PREFIX}${runId}`,
      permissions: {
        network: [INFRACOST_HOST],
        filesystem: {
          read: [planDir, ...installReads(binary, platform, "terraform", installEnv)],
          write: [],
        },
      },
    };
    const refusal = deps.sandbox.canConfine(policy);
    if (refusal !== null) {
      return unavailable(`the sandbox cannot confine Infracost on this machine: ${refusal}`);
    }
    sweepStale(runRoot, now());
    try {
      recordIacCostEgress(deps.db, { runId, now: now() });
    } catch {
      return unavailable("egress ledger unavailable");
    }
    try {
      mkdirSync(planDir, { recursive: true });
      mkdirSync(join(runDir, "home"));
      writeFileSync(join(planDir, "plan.json"), scrubbed, { mode: 0o600 });
      if (stopping) return unavailable("the gateway is stopping");
      return await spawnAndCollect(binary, policy, key, runDir);
    } catch {
      return unavailable("Infracost could not be started");
    } finally {
      removeRunDir(runDir);
    }
  };

  /** Every run is tracked until it has removed its run directory. */
  const run = (planJson: string): Promise<InfracostResult> => {
    const p = runOnce(planJson);
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
    return p;
  };

  /** Kills live children and settles once every in-flight run has finished its cleanup. */
  const killAll = async (): Promise<void> => {
    stopping = true;
    for (const child of live) child.kill("SIGKILL");
    await Promise.allSettled([...inflight]);
  };

  return { run, killAll };
}

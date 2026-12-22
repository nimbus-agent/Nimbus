import { resolve } from "node:path";
import type { IPCClient } from "../ipc-client/index.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { gatewayStartCommand } from "../lib/gateway-not-running.ts";
import {
  OWNER_NOT_APPROVED_EXIT,
  OWNER_REFUSED_EXIT,
  ownerNoLine,
  requireOwnerTerminal,
  type TtyState,
} from "../lib/owner-terminal.ts";
import { INTERACTIVE_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { type RunTool, runTool } from "../lib/run-git.ts";
import { streamJob } from "../lib/stream-job.ts";
import { type WithGatewayIpcOptions, withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { getCliPlatformPaths } from "../paths.ts";
import { installGuardHook, uninstallGuardHook } from "./guard-hook.ts";
import {
  runAllow,
  runCheckStaged,
  type StagedCommandDeps,
  showWithClient,
} from "./guard-staged.ts";

/**
 * `nimbus guard status [--json]` and `nimbus guard rebuild [--json]`: the customer-data guard's
 * fingerprint index. `status` prints counts only (never a customer value). `rebuild` rewrites every
 * fingerprint from the index and waits for the gateway's job to finish.
 *
 * `nimbus guard reveal <item-id> [--for <duration>]` lets agents see one item's customer identifiers until
 * the reveal expires (default 1 h, at most 24 h). The gateway asks the person at THIS terminal to type
 * `reveal to agents`; there is no `--yes`, and with no terminal nothing is sent. `reveal --list` and
 * `reveal --revoke <item-id>` need no approval (a revoke only narrows).
 *
 * The commit hook (slice 3): `install` / `uninstall` the git pre-commit hook (`guard-hook.ts`);
 * `check-staged` is what it runs, `allow` lets the next commit through for the records the owner approves at
 * THIS terminal (typed `allow this commit`), and `show <item-id>` names a record (`guard-staged.ts`).
 *
 * Owner-only: the connection declares kind `cli` before the call, or the gateway refuses it.
 */

export const GUARD_USAGE = [
  "Usage: nimbus guard status [--json]",
  "       nimbus guard rebuild [--json]",
  "       nimbus guard reveal <item-id> [--for <30m|1h|24h|minutes>]",
  "       nimbus guard reveal --list [--json]",
  "       nimbus guard reveal --revoke <item-id>",
  "       nimbus guard install [--repo <path>]",
  "       nimbus guard uninstall [--repo <path>]",
  "       nimbus guard check-staged [--repo <path>] [--commit]",
  "       nimbus guard allow [--repo <path>]",
  "       nimbus guard show <item-id>",
].join("\n");

/**
 * The full client: `reveal` registers the consent prompt handler on it, which takes an `IPCClient`
 * (status and rebuild use only `call` and the notification and close hooks).
 */
export type GuardClient = IPCClient;

/** The longest reveal the gateway grants (it cuts anything longer to this). */
const REVEAL_MAX_MS = 24 * 60 * 60 * 1000;

const KINDS = ["email", "phone", "name", "text"] as const;

/** Mirrors the gateway's `GuardStatus` (`guard/guard-rebuild.ts`). */
export interface GuardStatusResult {
  builtAt: number | null;
  stale: boolean;
  markedItems: number;
  fingerprints: Record<(typeof KINDS)[number], number>;
  ownDomains: string[];
  reveals: number;
}

export function renderGuardStatus(s: GuardStatusResult): string {
  const lines: string[] = [];
  if (s.builtAt === null || s.stale) {
    // The ASCII hyphen is deliberate: Windows consoles garble an em dash.
    lines.push(
      "Fingerprints: out of date (never built, marked stale, or a rebuild is running or was stopped) - run `nimbus guard rebuild` unless one is running",
    );
  } else {
    lines.push(`Fingerprints built: ${new Date(s.builtAt).toISOString()}`);
  }
  // The gateway counts these during a rebuild, so they are as of the last completed one.
  lines.push(
    `Customer items with fingerprints (at the last rebuild): ${String(s.markedItems)}`,
    "Fingerprints per kind (at the last rebuild):",
  );
  for (const k of KINDS) lines.push(`  ${k}: ${String(s.fingerprints[k] ?? 0)}`);
  lines.push(
    s.ownDomains.length === 0 ? "Own domains: none" : `Own domains: ${s.ownDomains.join(", ")}`,
    `Active reveals: ${String(s.reveals)}`,
  );
  return `${lines.join("\n")}\n`;
}

export interface GuardIo {
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
}

type GuardArgs =
  | { sub: "status" | "rebuild"; json: boolean }
  | { sub: "reveal"; itemId: string; forMs: number | undefined }
  | { sub: "revealList"; json: boolean }
  | { sub: "revealRevoke"; itemId: string }
  | {
      sub: "install" | "uninstall" | "check-staged" | "allow";
      repo: string | undefined;
      /** `check-staged --commit` (what the hook runs): end the check; without it, a dry run (ruling R14). */
      commit: boolean;
    }
  | { sub: "show"; itemId: string };

const REPO_SUBS = ["install", "uninstall", "check-staged", "allow"] as const;
const isRepoSub = (s: string | undefined): s is (typeof REPO_SUBS)[number] =>
  (REPO_SUBS as readonly (string | undefined)[]).includes(s);

/** `<sub> [--repo <path>]`, plus `[--commit]` for `check-staged`, in any order; or `undefined` (usage). */
function parseRepoSub(
  sub: (typeof REPO_SUBS)[number],
  rest: readonly string[],
): GuardArgs | undefined {
  let repo: string | undefined;
  let commit = false;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (flag === "--commit" && sub === "check-staged" && !commit) commit = true;
    else if (flag === "--repo" && repo === undefined && value !== undefined && value !== "") {
      repo = value;
      i += 1;
    } else return undefined;
  }
  return { sub, repo, commit };
}

/**
 * `--for`: `30m`, `1h`, `24h` or a bare number of minutes; more than zero and at most 24 hours. Anything
 * else is `undefined` (usage, exit 2).
 */
export function parseRevealFor(s: string): number | undefined {
  const m = /^(\d{1,5})([mh]?)$/.exec(s);
  if (m === null) return undefined;
  const ms = Number(m[1]) * (m[2] === "h" ? 3_600_000 : 60_000);
  return ms > 0 && ms <= REVEAL_MAX_MS ? ms : undefined;
}

const isItemId = (s: string | undefined): s is string =>
  s !== undefined && s !== "" && !s.startsWith("-");

function parseReveal(rest: readonly string[]): GuardArgs | undefined {
  const [first, second, third, ...more] = rest;
  if (first === "--list") {
    if (second === undefined) return { sub: "revealList", json: false };
    return second === "--json" && third === undefined
      ? { sub: "revealList", json: true }
      : undefined;
  }
  if (first === "--revoke") {
    return isItemId(second) && third === undefined
      ? { sub: "revealRevoke", itemId: second }
      : undefined;
  }
  if (!isItemId(first)) return undefined;
  if (second === undefined) return { sub: "reveal", itemId: first, forMs: undefined };
  if (second !== "--for" || third === undefined || more.length > 0) return undefined;
  const forMs = parseRevealFor(third);
  return forMs === undefined ? undefined : { sub: "reveal", itemId: first, forMs };
}

/** The parsed subcommand, or `undefined` for anything else (usage, exit 2). */
function parseGuardArgv(argv: readonly string[]): GuardArgs | undefined {
  const [sub, ...flags] = argv;
  if (sub === "reveal") return parseReveal(flags);
  if (isRepoSub(sub)) return parseRepoSub(sub, flags);
  if (sub === "show") {
    return isItemId(flags[0]) && flags.length === 1 ? { sub, itemId: flags[0] } : undefined;
  }
  if ((sub !== "status" && sub !== "rebuild") || flags.some((f) => f !== "--json")) {
    return undefined;
  }
  return { sub, json: flags.length > 0 };
}

type RevealResult =
  | { revealed: true; itemId: string; expiresAt: number; appliesAfterRebuild?: true }
  | {
      revealed: false;
      itemId: string;
      reason: "declined" | "no_answer" | "not_a_person" | "expired";
    };

/** A time in the reader's own zone (the expiry of a reveal). */
const localTime = (ms: number): string => new Date(ms).toLocaleString();

async function runReveal(
  args: Extract<GuardArgs, { sub: "reveal" }>,
  c: GuardClient,
  io: GuardIo,
): Promise<number> {
  // The connection's ONE consent handler is the person-only prompt (`connectionOptions`): no script answers it.
  const out = await c.call<RevealResult>("guard.reveal", {
    itemId: args.itemId,
    ...(args.forMs === undefined ? {} : { forMs: args.forMs }),
  });
  if (out.revealed) {
    io.out(
      `Revealed ${out.itemId} to agents until ${localTime(out.expiresAt)}: its customer email, phone and name show wherever they appear. \`nimbus guard reveal --revoke ${out.itemId}\` ends it sooner.\n`,
    );
    // Ruling F-3: while the guard is out of date a reveal exempts nothing.
    if (out.appliesAfterRebuild === true) {
      io.out(
        "The guard is rebuilding its fingerprints: the reveal takes effect once the rebuild finishes (`nimbus guard status`).\n",
      );
    }
    return 0;
  }
  if (out.reason === "not_a_person") {
    io.err(
      "nimbus: only a person at a terminal can approve a reveal, and this answer did not come from one; nothing was revealed\n",
    );
  } else if (out.reason === "expired") {
    io.err("nimbus: the reveal's time ran out before it was approved; nothing was revealed\n");
  } else {
    io.err(ownerNoLine(out.reason, "reveal declined; nothing was revealed"));
  }
  return OWNER_NOT_APPROVED_EXIT;
}

async function runRevealList(json: boolean, c: GuardClient, io: GuardIo): Promise<number> {
  const out = await c.call<{
    reveals: { itemId: string; expiresAt: number; revealedAt: number }[];
  }>("guard.revealList", {});
  if (json) io.out(`${JSON.stringify(out, null, 2)}\n`);
  else if (out.reveals.length === 0) io.out("No active reveals.\n");
  else for (const r of out.reveals) io.out(`${r.itemId}  until ${localTime(r.expiresAt)}\n`);
  return 0;
}

async function runRevealRevoke(itemId: string, c: GuardClient, io: GuardIo): Promise<number> {
  const out = await c.call<{ revoked: boolean }>("guard.revealRevoke", { itemId });
  io.out(out.revoked ? `Revoked the reveal of ${itemId}.\n` : `No active reveal for ${itemId}.\n`);
  return 0;
}

/** Runs one `guard` subcommand on a connection; returns the exit code. */
export async function runGuardWithClient(
  argv: readonly string[],
  c: GuardClient,
  io: GuardIo,
): Promise<number> {
  const parsed = parseGuardArgv(argv);
  if (parsed === undefined) {
    io.err(`${GUARD_USAGE}\n`);
    return 2;
  }
  await declareCliClientKind(c);
  if (parsed.sub === "reveal") return runReveal(parsed, c, io);
  if (parsed.sub === "revealList") return runRevealList(parsed.json, c, io);
  if (parsed.sub === "revealRevoke") return runRevealRevoke(parsed.itemId, c, io);
  if (parsed.sub === "show") return showWithClient(c, parsed.itemId, io);
  if ("repo" in parsed) {
    // Run through `runGuard`: they read the repository before (or without) connecting.
    io.err(`nimbus guard ${parsed.sub} runs only as a command\n`);
    return 2;
  }
  const { sub, json } = parsed;
  if (sub === "status") {
    const s = await c.call<GuardStatusResult>("guard.status", {});
    io.out(json ? `${JSON.stringify(s, null, 2)}\n` : renderGuardStatus(s));
    return 0;
  }
  const done = await streamJob<{
    jobId: string;
    items: number;
    marked: number;
    complete?: boolean;
    durationMs: number;
  }>(
    c,
    { method: "guard.rebuild", params: {} },
    {
      progressMethod: "guard.rebuildProgress",
      doneMethod: "guard.rebuildDone",
      errorMethod: "guard.rebuildError",
      onProgress: (n) => {
        const p = n as { done: number; total: number };
        if (!json) io.out(`progress: ${String(p.done)}/${String(p.total)}\n`);
      },
    },
  );
  if (done.complete === false) {
    if (json) io.out(`${JSON.stringify(done)}\n`);
    io.err(
      "Rebuild stopped early; fingerprints are out of date. Run `nimbus guard rebuild` again (it starts over), or restart the gateway (it resumes).\n",
    );
    return 1;
  }
  io.out(
    json
      ? `${JSON.stringify(done)}\n`
      : `Rebuilt fingerprints for ${String(done.items)} item(s); ${String(done.marked)} customer (${String(done.durationMs)} ms).\n`,
  );
  return 0;
}

/**
 * The connection a subcommand needs. `reveal` blocks on the owner's typed prompt (the gateway waits up to
 * 120 s), so it gets the interactive budget, and its ONE consent handler is the person-only prompt
 * (`kind: "human"`: `NIMBUS_SCRIPT_CONSENT_SOURCE` is ignored). Everything else keeps the defaults.
 */
export function connectionOptions(parsed: { readonly sub: string }): WithGatewayIpcOptions {
  return parsed.sub === "reveal" || parsed.sub === "allow"
    ? { consent: { kind: "human" }, requestTimeoutMs: INTERACTIVE_RPC_TIMEOUT_MS }
    : {};
}

export interface GuardDeps {
  readonly withIpc?: <T>(
    fn: (c: GuardClient) => Promise<T>,
    opts: WithGatewayIpcOptions,
  ) => Promise<T>;
  readonly io?: GuardIo;
  /** Test seam: this process's terminal state by default. */
  readonly tty?: TtyState;
  /** Test seam: how `git` runs (the hook and the commit check). */
  readonly runGit?: RunTool;
  /** Test seam: the repository when `--repo` is not given (the current directory by default). */
  readonly cwd?: string;
}

/** `install`, `uninstall`, `check-staged` and `allow`: they read the repository first; returns the exit code. */
function runRepoSub(
  parsed: Extract<GuardArgs, { repo: string | undefined }>,
  deps: StagedCommandDeps,
  cwd: string,
): Promise<number> {
  const repo = resolve(cwd, parsed.repo ?? "."); // git is run in it AND given it as `-C`
  if (parsed.sub === "install") return installGuardHook(repo, deps);
  if (parsed.sub === "uninstall") return uninstallGuardHook(repo, deps);
  if (parsed.sub === "check-staged") return runCheckStaged(repo, deps, parsed.commit);
  return runAllow(repo, deps, connectionOptions(parsed));
}

export async function runGuard(argv: string[], deps: GuardDeps = {}): Promise<void> {
  const io: GuardIo = deps.io ?? {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  };
  // Usage is checked before connecting, so a bad command says so even when the gateway is stopped.
  const parsed = parseGuardArgv(argv);
  if (parsed === undefined) {
    io.err(`${GUARD_USAGE}\n`);
    process.exitCode = OWNER_REFUSED_EXIT;
    return;
  }
  // Person-only (OR-P2-NOTTY): with no terminal, say so and send nothing, before connecting.
  if (
    (parsed.sub === "reveal" || parsed.sub === "allow") &&
    !requireOwnerTerminal(
      `nimbus guard ${parsed.sub}`,
      {
        err: io.err,
        setExitCode: (code) => {
          process.exitCode = code;
        },
      },
      deps.tty === undefined ? {} : { tty: deps.tty },
    )
  ) {
    return;
  }
  const withIpc =
    deps.withIpc ??
    (<T>(fn: (c: GuardClient) => Promise<T>, opts: WithGatewayIpcOptions) =>
      withGatewayIpc(fn, getCliPlatformPaths(), opts));
  try {
    if ("repo" in parsed) {
      const code = await runRepoSub(
        parsed,
        {
          run: deps.runGit ?? runTool,
          withIpc,
          io,
          startCommand: gatewayStartCommand(getCliPlatformPaths().demo === true),
        },
        deps.cwd ?? process.cwd(),
      );
      if (code !== 0) process.exitCode = code;
      return;
    }
    const code = await withIpc((c) => runGuardWithClient(argv, c, io), connectionOptions(parsed));
    if (code !== 0) process.exitCode = code;
  } catch (e) {
    io.err(`nimbus guard: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}

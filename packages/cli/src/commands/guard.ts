import type { IPCClient } from "../ipc-client/index.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { streamJob } from "../lib/stream-job.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";

/**
 * `nimbus guard status [--json]` and `nimbus guard rebuild [--json]`: the customer-data guard's
 * fingerprint index. `status` prints counts only (never a customer value). `rebuild` rewrites every
 * fingerprint from the index and waits for the gateway's job to finish.
 *
 * Owner-only: the connection declares kind `cli` before the call, or the gateway refuses it.
 */

export const GUARD_USAGE = "Usage: nimbus guard status [--json] | nimbus guard rebuild [--json]";

export type GuardClient = Pick<
  IPCClient,
  "call" | "onNotification" | "offNotification" | "onClose" | "offClose"
>;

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

/** The subcommand and `--json`, or `undefined` for anything else (usage, exit 2). */
function parseGuardArgv(
  argv: readonly string[],
): { sub: "status" | "rebuild"; json: boolean } | undefined {
  const [sub, ...flags] = argv;
  if ((sub !== "status" && sub !== "rebuild") || flags.some((f) => f !== "--json")) {
    return undefined;
  }
  return { sub, json: flags.length > 0 };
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
  const { sub, json } = parsed;
  await declareCliClientKind(c);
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

export interface GuardDeps {
  readonly withIpc?: <T>(fn: (c: GuardClient) => Promise<T>) => Promise<T>;
  readonly io?: GuardIo;
}

export async function runGuard(argv: string[], deps: GuardDeps = {}): Promise<void> {
  const io: GuardIo = deps.io ?? {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  };
  // Usage is checked before connecting, so a bad command says so even when the gateway is stopped.
  if (parseGuardArgv(argv) === undefined) {
    io.err(`${GUARD_USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  const withIpc = deps.withIpc ?? withGatewayIpc;
  try {
    const code = await withIpc((c) => runGuardWithClient(argv, c, io));
    if (code !== 0) process.exitCode = code;
  } catch (e) {
    io.err(`nimbus guard: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  }
}

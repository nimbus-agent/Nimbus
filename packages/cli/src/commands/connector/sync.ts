/** `nimbus connector sync`: asks for a sync and, on a terminal, shows it live until it ends. */

import { setTimeout as delay } from "node:timers/promises";
import { hasOwnerTerminal } from "../../lib/owner-terminal.ts";
import { BATCH_RPC_TIMEOUT_MS } from "../../lib/rpc-timeouts.ts";
import { parseFlags } from "./flags.ts";
import { type SyncStatus, type SyncStatusWithTelemetry, truncateText, withIpc } from "./shared.ts";
import { elapsed, itemCount, progressText } from "./sync-progress.ts";

const USAGE = "Usage: nimbus connector sync <service> [--full | --force] [--no-wait]";
const LOOK_EVERY_MS = 1_000;
/** `128 + SIGINT`, what a shell reports for a program ended with Ctrl+C. */
const INTERRUPTED_EXIT = 130;

type SyncParams = { serviceId: string; full?: boolean; wait?: boolean };
type SyncReply = { ok: boolean; accepted?: boolean };

/** What the live line needs from the outside, so a test needs no terminal and no clock. */
export interface WatchDeps {
  readonly call: <T>(method: string, params: unknown) => Promise<T>;
  readonly now: () => number;
  /** Resolves after `ms`, or as soon as `stop` is aborted. */
  readonly sleep: (ms: number, stop: AbortSignal) => Promise<void>;
  /** Replaces the live line; an empty text removes it. */
  readonly draw: (text: string) => void;
  /** Aborted when the owner presses Ctrl+C. */
  readonly interrupted: AbortSignal;
}

export type WatchResult =
  | { readonly kind: "done"; readonly line: string }
  | { readonly kind: "failed"; readonly line: string }
  | { readonly kind: "left" };

const FAILED_HEALTH: ReadonlySet<string> = new Set([
  "degraded",
  "error",
  "not_configured",
  "rate_limited",
  "unauthenticated",
]);

const REASONS: Readonly<Record<string, string>> = {
  not_configured: "no sign-in is stored",
  rate_limited: "the service takes no more requests for now; Nimbus goes on by itself later",
  unauthenticated: "the service refused the sign-in",
};

/** Why the sync that just ended did not succeed, or `null`. A pause from before it says nothing. */
function failureOf(row: SyncStatus, wasPaused: boolean): string | null {
  const health = row.healthState ?? "";
  const failed =
    row.status === "error" ||
    row.status === "backoff" ||
    (row.status === "paused" && !wasPaused) ||
    FAILED_HEALTH.has(health);
  if (!failed) return null;
  const why = row.lastError ?? REASONS[health] ?? row.status;
  const signIn = health === "unauthenticated" || health === "not_configured";
  return signIn ? `${why}\nSign in: nimbus connector auth ${row.serviceId}` : why;
}

const LEFT = Symbol("left");

/** Draws `line` once a second until `work` settles or the owner stops watching. */
async function drawUntil<T>(deps: WatchDeps, work: Promise<T>, line: () => string): Promise<T> {
  const settled = new AbortController();
  const stop = AbortSignal.any([deps.interrupted, settled.signal]);
  const drawing = async (): Promise<void> => {
    while (!stop.aborted) {
      deps.draw(line());
      await deps.sleep(LOOK_EVERY_MS, stop);
    }
  };
  void drawing();
  return await work.finally(() => settled.abort());
}

/** `work`, or `LEFT` when the owner stops watching first. Takes its listener back: a sync is watched for hours. */
function orLeft<T>(interrupted: AbortSignal, work: Promise<T>): Promise<T | typeof LEFT> {
  if (interrupted.aborted) {
    work.catch(() => undefined);
    return Promise.resolve(LEFT);
  }
  return new Promise((resolve, reject) => {
    const leave = (): void => resolve(LEFT);
    interrupted.addEventListener("abort", leave, { once: true });
    work.then(resolve, reject).finally(() => interrupted.removeEventListener("abort", leave));
  });
}

/** Leaves no timer behind that would keep the finished command alive. */
async function pause(ms: number, stop: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal: stop }).catch(() => undefined);
}

/** Asks for the sync and draws its progress until nothing of it runs or waits any more. */
export async function watchSync(deps: WatchDeps, params: SyncParams): Promise<WatchResult> {
  const service = params.serviceId;
  const look = async (includeStats: boolean): Promise<SyncStatusWithTelemetry> =>
    deps.call("connector.status", {
      serviceId: service,
      ...(includeStats ? { includeStats } : {}),
    });

  const before = await look(false);
  const askedAt = deps.now();
  const asked = deps.call<SyncReply>("connector.sync", { ...params, wait: false });
  // A gateway that does not know `wait` answers only when the first part is done.
  const reply = await orLeft(
    deps.interrupted,
    drawUntil(deps, asked, () => `${service}   syncing   ${elapsed(deps.now() - askedAt)}`),
  );
  if (reply === LEFT) return { kind: "left" };
  if (reply.accepted !== true) return { kind: "done", line: `Synced: ${service}` };

  // From here on the sync is the gateway's: an error is one of the watching.
  const watched = async (includeStats: boolean): Promise<SyncStatusWithTelemetry> => {
    try {
      return await look(includeStats);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new Error(`Cannot watch the sync of ${service} any more: ${why}`);
    }
  };
  let saved = 0;
  let startedAt = askedAt;
  for (;;) {
    const row = await orLeft(deps.interrupted, watched(false));
    if (row === LEFT) return { kind: "left" };
    if (row.progress === undefined) break;
    saved = row.progress.itemsSaved ?? saved;
    startedAt = row.progress.startedAt ?? startedAt;
    deps.draw(`${service}   ${progressText(row.progress, deps.now())}`);
    await deps.sleep(LOOK_EVERY_MS, deps.interrupted);
    if (deps.interrupted.aborted) return { kind: "left" };
  }

  const end = await watched(true);
  // What was saved after the last look, and by a sync faster than one look, is in the run records.
  const recorded = (end.telemetry ?? [])
    .filter((run) => run.startedAt >= startedAt)
    .reduce((sum, run) => sum + run.itemsUpserted, 0);
  const items = itemCount(Math.max(saved, recorded));
  const time = elapsed(deps.now() - startedAt);
  const why = failureOf(end, before.status === "paused");
  const note =
    end.stoppedEarly === undefined ? "" : `\nIt did not read everything: ${end.stoppedEarly}`;
  return why === null
    ? { kind: "done", line: `Synced: ${service}   ${items}   ${time}${note}` }
    : { kind: "failed", line: `${service} did not finish after ${time} (${items} saved): ${why}` };
}

function drawOnTerminal(text: string): void {
  // One column stays free: a full line would wrap, and the next draw would leave it behind.
  const width = Math.max(20, (process.stdout.columns ?? 80) - 1);
  process.stdout.write(`\r\u001b[2K${truncateText(text, width)}`);
}

async function runLive(params: SyncParams): Promise<void> {
  const stop = new AbortController();
  const interrupt = (): void => stop.abort();
  process.on("SIGINT", interrupt);
  try {
    const result = await withIpc(
      (c) =>
        watchSync(
          {
            call: (method, p) => c.call(method, p),
            now: Date.now,
            sleep: pause,
            draw: drawOnTerminal,
            interrupted: stop.signal,
          },
          params,
        ),
      undefined,
      BATCH_RPC_TIMEOUT_MS,
    );
    drawOnTerminal("");
    if (result.kind === "failed") throw new Error(result.line);
    if (result.kind === "done") {
      console.log(result.line);
      return;
    }
    console.log(`Stopped watching. The sync of ${params.serviceId} goes on.`);
    process.exitCode = INTERRUPTED_EXIT;
  } catch (err) {
    drawOnTerminal("");
    throw err;
  } finally {
    process.off("SIGINT", interrupt);
  }
}

export async function runConnectorSync(tail: string[]): Promise<void> {
  const { rest, full, noWait } = parseFlags(tail);
  const service = rest[0];
  if (service === undefined) throw new Error(USAGE);
  const params: SyncParams = { serviceId: service, ...(full === true ? { full: true } : {}) };
  if (noWait !== true && hasOwnerTerminal()) {
    await runLive(params);
    return;
  }
  const asked = noWait === true ? { ...params, wait: false } : params;
  // Without `wait: false` the gateway answers when the first part of the sync is done, its time in
  // the queue included, so this needs the batch budget.
  const reply = await withIpc(
    (c) => c.call<SyncReply>("connector.sync", asked),
    undefined,
    BATCH_RPC_TIMEOUT_MS,
  );
  const suffix = full === true ? " (full)" : "";
  const word = reply.accepted === true ? "Sync requested" : "Synced";
  console.log(`${word}: ${service}${suffix}`);
}

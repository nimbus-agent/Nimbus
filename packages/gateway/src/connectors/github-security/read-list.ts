// One turn of one of GitHub's alert lists: everything open once a day, in between only what changed. An alert GitHub no
// longer lists as open is asked for by its number, because the list alone does not say what became of it.

import type { StoredGithubAlert } from "../../sync/github-alert-capabilities.ts";
import type { SyncContext, SyncRequestFailedError } from "../../sync/types.ts";
import type { SyncUpsertRow } from "../_lib/paginated-sync.ts";
import {
  type AlertList,
  alertExternalId,
  GITHUB_SECURITY_SERVICE_ID,
  type MappedAlert,
  mapAlert,
} from "./alert-mapping.ts";
import type { AlertClient, ListQuery, PageNext } from "./alert-request.ts";
import type { ListMemory } from "./read-state.ts";

export const MAX_PAGES = 5;
const MAX_SINGLE_READS = 10;
const HOUR_MS = 60 * 60_000;
const WHOLE_EVERY_MS = 24 * HOUR_MS;
/** A change GitHub listed late, or this computer's clock a little ahead, is still seen. */
const OVERLAP_MS = 10 * 60_000;

export type ListRun = {
  readonly ctx: SyncContext;
  readonly client: AlertClient;
  readonly webOrigin: string;
  readonly nowMs: number;
  /** How many requests this run may still make. */
  readonly requestsLeft: () => number;
};

/** What to remember of the list, and why it failed if it did. */
type Outcome = { readonly memory: ListMemory; readonly error: SyncRequestFailedError | null };

export type ListTurn = Outcome & {
  readonly upserted: number;
  readonly deleted: number;
  readonly unreadable: number;
};

type Target = { readonly repo: string; readonly list: AlertList };

/** Counts and writes the alerts of one turn. */
class Writer {
  upserted = 0;
  deleted = 0;
  unreadable = 0;
  private readonly stored: ReadonlyMap<number, StoredGithubAlert>;

  constructor(
    private readonly run: ListRun,
    private readonly target: Target,
  ) {
    const { repo, list } = target;
    const own = run.ctx.storedGithubAlerts(repo).filter((a) => a.list === list);
    this.stored = new Map(own.map((a) => [a.number, a]));
  }

  has(number: number): boolean {
    return this.stored.has(number);
  }

  openNotIn(seen: ReadonlySet<number>): number[] {
    return [...this.stored.values()]
      .filter((a) => a.open && !seen.has(a.number))
      .map((a) => a.number)
      .toSorted((a, b) => a - b);
  }

  map(raw: unknown): MappedAlert | null {
    const { repo, list } = this.target;
    const { webOrigin, nowMs } = this.run;
    return mapAlert(list, raw, { repo, webOrigin, syncedAt: nowMs });
  }

  /** The readable ones of a page. */
  mapAll(raws: readonly unknown[]): MappedAlert[] {
    const mapped = raws.flatMap((raw) => this.map(raw) ?? []);
    this.unreadable += raws.length - mapped.length;
    return mapped;
  }

  write(alerts: readonly MappedAlert[]): void {
    const rows: SyncUpsertRow[] = alerts.flatMap((a) => a.row ?? []);
    const dropped = alerts.filter((a) => a.row === null && this.has(a.number));
    if (rows.length + dropped.length === 0) return;
    this.run.ctx.writeBatch(() => {
      for (const row of rows) this.run.ctx.upsertItem(row);
      for (const { number } of dropped) this.remove(number);
    });
    this.upserted += rows.length;
  }

  remove(number: number): void {
    const { repo, list } = this.target;
    this.run.ctx.deleteItem(GITHUB_SECURITY_SERVICE_ID, alertExternalId(repo, list, number));
    this.deleted += 1;
  }
}

/**
 * Asks for the stored open alerts that the whole list no longer has, ten a turn. True when the rest must not wait for
 * the next day: some are left, and it is not only because GitHub refuses to show them.
 */
async function settleMissing(
  run: ListRun,
  target: Target,
  writer: Writer,
  seen: ReadonlySet<number>,
): Promise<boolean> {
  const missing = writer.openNotIn(seen);
  if (missing.length === 0) return false;
  // Another start every hour, so that ten GitHub refuses do not hide the others for ever.
  const start = Math.floor(run.nowMs / HOUR_MS) % missing.length;
  const turn = [...missing.slice(start), ...missing.slice(0, start)].slice(0, MAX_SINGLE_READS);
  let asked = 0;
  let settled = 0;
  for (const number of turn) {
    if (run.requestsLeft() < 1) break;
    asked += 1;
    const answer = await run.client.one(target.repo, target.list, number);
    if (answer.kind === "gone") writer.remove(number);
    const alert = answer.kind === "alert" ? writer.map(answer.alert) : null;
    const same = alert?.number === number;
    if (same) writer.write([alert]);
    if (same || answer.kind === "gone") settled += 1;
  }
  return asked < missing.length && (settled > 0 || asked === 0);
}

type Walk =
  | { readonly kind: "ended" }
  | { readonly kind: "cut" }
  | { readonly kind: "stopped"; readonly outcome: Outcome };

/** Page after page until `take` has enough, the list ends or five pages were read. */
async function walk(
  run: ListRun,
  target: Target,
  before: ListMemory,
  query: ListQuery,
  take: (alerts: readonly unknown[]) => boolean,
): Promise<Walk> {
  let next: PageNext = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = await run.client.page(target.repo, target.list, query, next);
    if (answer.kind !== "page") {
      const state = answer.kind === "refused" ? answer.state : "failed";
      // The next turn reads everything: what changed since the last good one is not known.
      const memory = {
        state,
        completeMs: before.completeMs,
        attemptMs: run.nowMs,
        wholeMs: null,
      } as const;
      const error = answer.kind === "failed" ? answer.error : null;
      return { kind: "stopped", outcome: { memory, error } };
    }
    if (take(answer.alerts) || answer.next === null) return { kind: "ended" };
    next = answer.next;
  }
  return { kind: "cut" };
}

/** Stores what changed since shortly before `completeMs`: the open alerts, and those already in the index. */
function walkChanges(
  run: ListRun,
  target: Target,
  before: ListMemory,
  completeMs: number,
  writer: Writer,
): Promise<Walk> {
  const sinceMs = completeMs - OVERLAP_MS;
  return walk(run, target, before, { mode: "changed" }, (raws) => {
    const alerts = writer.mapAll(raws);
    const old = alerts.findIndex((a) => a.changedMs !== null && a.changedMs < sinceMs);
    const changed = old === -1 ? alerts : alerts.slice(0, old);
    writer.write(changed.filter((a) => a.open || writer.has(a.number)));
    return old !== -1;
  });
}

async function readWhole(
  run: ListRun,
  target: Target,
  before: ListMemory,
  writer: Writer,
): Promise<Outcome> {
  const { nowMs } = run;
  const seen = new Set<number>();
  const ended = await walk(run, target, before, { mode: "whole" }, (raws) => {
    const alerts = writer.mapAll(raws);
    for (const a of alerts) seen.add(a.number);
    writer.write(alerts);
    return false;
  });
  if (ended.kind === "stopped") return ended.outcome;
  const read = { completeMs: nowMs, attemptMs: nowMs, wholeMs: nowMs };
  if (ended.kind === "cut") {
    // What a cut list does not hold may be open still, so nothing is asked for by number. What was closed since the last
    // read is among the changes; if they are cut too, it goes on from here, or it would read the same ones for ever.
    const changes =
      before.completeMs === null
        ? null
        : await walkChanges(run, target, before, before.completeMs, writer);
    if (changes?.kind === "stopped") return changes.outcome;
    return { memory: { ...read, state: "cut" }, error: null };
  }
  const goOn = await settleMissing(run, target, writer, seen);
  return { memory: { ...read, state: "read", wholeMs: goOn ? null : nowMs }, error: null };
}

async function readChanged(
  run: ListRun,
  target: Target,
  before: ListMemory,
  completeMs: number,
  writer: Writer,
): Promise<Outcome> {
  const { nowMs } = run;
  const ended = await walkChanges(run, target, before, completeMs, writer);
  if (ended.kind === "stopped") return ended.outcome;
  // A list that was cut stays cut: only a whole read that reaches its end can say more.
  const memory: ListMemory =
    ended.kind === "cut"
      ? { state: "cut", completeMs: before.completeMs, attemptMs: nowMs, wholeMs: null }
      : { ...before, completeMs: nowMs, attemptMs: nowMs };
  return { memory, error: null };
}

export async function readList(
  run: ListRun,
  target: Target,
  before: ListMemory,
): Promise<ListTurn> {
  const writer = new Writer(run, target);
  const { completeMs, wholeMs } = before;
  const restsNot = wholeMs === null || run.nowMs - wholeMs >= WHOLE_EVERY_MS;
  // The owner who asks for a sync wants to see everything as it is now, a changed rating too.
  const outcome =
    completeMs === null || restsNot || run.ctx.forced
      ? await readWhole(run, target, before, writer)
      : await readChanged(run, target, before, completeMs, writer);
  const { upserted, deleted, unreadable } = writer;
  return { ...outcome, upserted, deleted, unreadable };
}

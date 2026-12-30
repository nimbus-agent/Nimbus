// One Region's turn: its detector, then everything that is open or only what changed, then whether some of the stored
// threats are still open. A threat is closed only by an answer about that very threat: a list that is cut, damaged or
// missing says nothing about what it does not hold.

import type { StoredThreat } from "../../sync/threat-capabilities.ts";
import type { SyncContext, SyncRequestFailedError } from "../../sync/types.ts";
import type { SyncUpsertRow } from "../_lib/paginated-sync.ts";
import { type FindingQuery, type GuarddutyClient, GuarddutyError } from "./guardduty-client.ts";
import { type RegionMemory, unreadRegion } from "./region-state.ts";
import {
  GUARDDUTY_SERVICE_ID,
  type MappedThreat,
  mapThreat,
  type ThreatState,
} from "./threat-mapping.ts";

const DETECTOR_INTERVAL_MS = 60 * 60_000;
const WHOLE_INTERVAL_MS = 24 * 60 * 60_000;
/** How far back a change read begins before the last one, for changes GuardDuty lists late. */
const OVERLAP_MS = 10 * 60_000;
/** Without activity for longer than this, a threat found by the first read is an old one. */
const OLD_AFTER_MS = 24 * 60 * 60_000;
const MAX_LISTED = 3000;
const MAX_STORED = 1000;
const MAX_CHANGED = 1000;
const MAX_ASKED_FOR = 100;
/** What `get-findings` takes at once. */
const BATCH = 50;

export type RegionRun = {
  readonly ctx: SyncContext;
  readonly client: GuarddutyClient;
  /** When the run began. */
  readonly nowMs: number;
  readonly now: () => number;
};

export type RegionTurn = {
  readonly after: RegionMemory;
  readonly error: SyncRequestFailedError | null;
  readonly stored: number;
  readonly unreadable: number;
};

/** What a turn has done so far. It goes on counting when a step fails. */
type Tally = { stored: number; unreadable: number };
type Detected = RegionMemory & { readonly detectorId: string };

const hasDetector = (m: RegionMemory): m is Detected => m.detectorId !== null;

function batchesOf(ids: readonly string[]): readonly (readonly string[])[] {
  return Array.from({ length: Math.ceil(ids.length / BATCH) }, (_, i) =>
    ids.slice(i * BATCH, (i + 1) * BATCH),
  );
}

export function closedThreat(
  threat: StoredThreat,
  state: Exclude<ThreatState, "open">,
  nowMs: number,
): SyncUpsertRow {
  return { ...threat.row, metadata: { ...threat.row.metadata, state, closed_at_ms: nowMs } };
}

/** Each row carries the time of writing: a record of an older state is recognised by it. */
export function writeThreats(
  run: Pick<RegionRun, "now"> & {
    readonly ctx: Pick<SyncContext, "writeBatch" | "upsertItem">;
  },
  rows: readonly SyncUpsertRow[],
): void {
  if (rows.length === 0) return;
  const syncedAt = run.now();
  run.ctx.writeBatch(() => {
    for (const row of rows) run.ctx.upsertItem({ ...row, syncedAt });
  });
}

/** Whether a finding was old when Nimbus first looked, and has not been seen again since. */
function isBaseline(
  lastSeenMs: number | null,
  known: StoredThreat | null,
  run: { readonly nowMs: number; readonly first: boolean },
): boolean {
  const old = lastSeenMs === null || run.nowMs - lastSeenMs > OLD_AFTER_MS;
  if (known === null) return run.first && old;
  if (known.baseline === undefined) return old;
  if (!known.baseline || lastSeenMs === null) return known.baseline;
  return known.lastSeenMs === null ? old : lastSeenMs <= known.lastSeenMs;
}

function rowOf(
  threat: MappedThreat,
  known: StoredThreat | null,
  run: { readonly nowMs: number; readonly first: boolean },
): SyncUpsertRow {
  const { metadata } = threat.row;
  const closedAtMs = threat.state === "open" ? null : (known?.closedAtMs ?? run.nowMs);
  const baseline = isBaseline(threat.lastSeenMs, known, run);
  return { ...threat.row, metadata: { ...metadata, closed_at_ms: closedAtMs, baseline } };
}

/** Fetches `ids` and stores at most `room` of them. An archived one counts only when it was stored before. */
async function fetchAndStore(
  run: RegionRun,
  m: Detected,
  ids: readonly string[],
  room: number,
  tally: Tally,
): Promise<{ readonly stored: number; readonly left: boolean }> {
  const { ctx, client, nowMs } = run;
  const { detectorId } = m;
  const first = m.completeMs === null;
  const rows: SyncUpsertRow[] = [];
  let left = false;
  for (const raw of await client.findings(m.region, detectorId, ids)) {
    const threat = mapThreat(raw, { detectorId, nowMs });
    if (threat === null) tally.unreadable += 1;
    if (threat === null || threat === "sample") continue;
    const known = ctx.storedThreat(threat.id);
    if (threat.state !== "open" && known === null) continue;
    if (threat.state === "open" && rows.length >= room) left = true;
    else rows.push(rowOf(threat, known, { nowMs, first }));
  }
  writeThreats(run, rows);
  tally.stored += rows.length;
  return { stored: rows.length, left };
}

async function detect(run: RegionRun, before: RegionMemory): Promise<RegionMemory> {
  const { nowMs } = run;
  const known =
    hasDetector(before) &&
    before.detectorMs !== null &&
    nowMs - before.detectorMs < DETECTOR_INTERVAL_MS;
  if (known) return { ...before, attemptMs: nowMs };
  const detectorId = await run.client.detector(before.region);
  const asked = { detectorMs: nowMs, attemptMs: nowMs };
  if (detectorId !== null && detectorId === before.detectorId) return { ...before, ...asked };
  const state = detectorId === null ? "no_detector" : "not_read_yet";
  return { ...unreadRegion(before.region), name: before.name, ...asked, detectorId, state };
}

/** Everything that is open, the worst first, until 1,000 are stored. */
async function readWhole(run: RegionRun, m: Detected, tally: Tally): Promise<RegionMemory> {
  const { nowMs } = run;
  const list = await run.client.findingIds(m.region, m.detectorId, { kind: "open" }, MAX_LISTED);
  let room = MAX_STORED;
  let { cut } = list;
  for (const batch of batchesOf(list.ids)) {
    if (room === 0) {
      cut = true;
      break;
    }
    const got = await fetchAndStore(run, m, batch, room, tally);
    room -= got.stored;
    cut ||= got.left;
  }
  return { ...m, state: cut ? "cut" : "read", completeMs: nowMs, wholeMs: nowMs };
}

async function readChanged(
  run: RegionRun,
  m: Detected,
  completeMs: number,
  tally: Tally,
): Promise<RegionMemory> {
  const query: FindingQuery = { kind: "changed", sinceMs: completeMs - OVERLAP_MS };
  const list = await run.client.findingIds(m.region, m.detectorId, query, MAX_CHANGED);
  for (const batch of batchesOf(list.ids)) {
    await fetchAndStore(run, m, batch, Number.POSITIVE_INFINITY, tally);
  }
  // Which changes are missing is not known, so the next turn asks for everything that is open.
  return list.cut ? { ...m, state: "cut", wholeMs: null } : { ...m, completeMs: run.nowMs };
}

/** Which of `ids` GuardDuty has; an answer that may be incomplete is no answer. */
async function present(
  run: RegionRun,
  m: Detected,
  ids: readonly string[],
  openOnly: boolean,
): Promise<ReadonlySet<string> | null> {
  const query: FindingQuery = { kind: "ids", ids, openOnly };
  const list = await run.client.findingIds(m.region, m.detectorId, query, MAX_ASKED_FOR);
  return list.cut ? null : new Set(list.ids);
}

/** False when an answer was cut, so that the same ones are asked for next time. */
async function settle(
  run: RegionRun,
  m: Detected,
  threats: readonly StoredThreat[],
  tally: Tally,
): Promise<boolean> {
  const ids = threats.map((t) => t.id);
  const open = await present(run, m, ids, true);
  if (open === null) return false;
  const missing = ids.filter((id) => !open.has(id));
  if (missing.length === 0) return true;
  const there = await present(run, m, missing, false);
  if (there === null) return false;
  const gone = threats.filter((t) => !open.has(t.id) && !there.has(t.id));
  writeThreats(
    run,
    gone.map((t) => closedThreat(t, "gone", run.nowMs)),
  );
  tally.stored += gone.length;
  const archived = missing.filter((id) => there.has(id));
  if (archived.length > 0) {
    await fetchAndStore(run, m, archived, Number.POSITIVE_INFINITY, tally);
  }
  return true;
}

/** Asks for some of the stored open threats by id: archiving one does not always change its time. */
async function stillOpen(run: RegionRun, m: Detected, tally: Tally): Promise<RegionMemory> {
  const threats = run.ctx.storedOpenThreats(m.detectorId, m.afterId, MAX_ASKED_FOR);
  const next = threats.length < MAX_ASKED_FOR ? null : (threats.at(-1)?.id ?? null);
  try {
    for (let i = 0; i < threats.length; i += BATCH) {
      if (!(await settle(run, m, threats.slice(i, i + BATCH), tally))) return m;
    }
    return { ...m, afterId: next };
  } catch (e) {
    if (!(e instanceof GuarddutyError)) throw e;
    run.ctx.logger.warn(
      { serviceId: GUARDDUTY_SERVICE_ID, region: m.name, reason: e.error.message },
      "guardduty sync: could not ask whether stored threats are still open; they are asked for again",
    );
    return m;
  }
}

/** Once a day, for whatever a list of changes did not show. */
function wholeIsDue(m: RegionMemory, nowMs: number): boolean {
  return m.wholeMs === null || nowMs - m.wholeMs >= WHOLE_INTERVAL_MS;
}

export async function readRegion(run: RegionRun, before: RegionMemory): Promise<RegionTurn> {
  const tally: Tally = { stored: 0, unreadable: 0 };
  let after: RegionMemory = { ...before, attemptMs: run.nowMs };
  try {
    after = await detect(run, before);
    if (!hasDetector(after)) return { after, error: null, ...tally };
    const { completeMs } = after;
    const read =
      completeMs === null || wholeIsDue(after, run.nowMs)
        ? await readWhole(run, after, tally)
        : await readChanged(run, after, completeMs, tally);
    after = read;
    if (hasDetector(read)) after = await stillOpen(run, read, tally);
    // Stays until a whole read finds none: an unread threat must not pass for no threat.
    if (tally.unreadable > 0) after = { ...after, state: "unreadable" };
    return { after, error: null, ...tally };
  } catch (e) {
    if (!(e instanceof GuarddutyError)) throw e;
    // No detector time: the failure may mean that the detector was replaced. No whole time: what was missed is unknown.
    after = { ...after, state: e.state, detectorMs: null, wholeMs: null };
    return { after, error: e.error, ...tally };
  }
}

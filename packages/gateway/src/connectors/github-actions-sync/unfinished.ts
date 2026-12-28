import { setTimeout as delay } from "node:timers/promises";

import { RUN_MARK, type StoredCiRun } from "../../index/ci-run-store.ts";
import { isValidRepoId } from "../../servicecatalog/repo-file-fetch.ts";
import { storedRunIsUnfinished } from "../ci-run-refresh.ts";
import { asRecord, numberField } from "../unknown-record.ts";
import { type GhaRun, repoUrl, SERVICE_ID, tryGithubGet } from "./api.ts";
import { writeRun } from "./run-row.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const PASS_EVERY_MS = 5 * MINUTE_MS;
const REQUESTS_PER_PASS = 25;
const FAILURES_PER_REPO = 5;
const SLICE = 1_000;

interface Waiting {
  readonly askedAt: number;
  readonly until: number;
  readonly failures: number;
}

/** What this process remembers between passes; a restart only asks a few runs once more. */
export interface UnfinishedMemory {
  nextPassAt: number;
  /** Runs whose question was not answered, by external id; never more than there are unfinished ones. */
  readonly waiting: Map<string, Waiting>;
  /** Repositories with too many of them, by lower-case name. */
  readonly paused: Map<string, number>;
}

export function newUnfinishedMemory(): UnfinishedMemory {
  return { nextPassAt: 0, waiting: new Map(), paused: new Map() };
}

/** How long an answer stays good: a run that is still waiting after days is not asked for every minute. */
export function askAgainAfterMs(ageMs: number): number {
  if (ageMs < HOUR_MS) return 5 * MINUTE_MS;
  if (ageMs < DAY_MS) return 30 * MINUTE_MS;
  if (ageMs < WEEK_MS) return 6 * HOUR_MS;
  return WEEK_MS;
}

interface DueRun {
  readonly row: StoredCiRun;
  readonly full: string;
  readonly id: number;
}

function asDue(run: GhaRun, memory: UnfinishedMemory, row: StoredCiRun): DueRun | null {
  const cut = row.externalId.indexOf(RUN_MARK);
  const full = row.externalId.slice(0, Math.max(0, cut));
  const digits = row.externalId.slice(cut + RUN_MARK.length);
  const id = Number(digits);
  if (!isValidRepoId("github", full) || !/^[1-9]\d*$/.test(digits)) return null;
  if (!Number.isSafeInteger(id)) return null;
  if (row.url?.startsWith(`${run.base.webOrigin}/`) !== true) return null;
  if (!storedRunIsUnfinished(() => row.metadata, SERVICE_ID, row.externalId)) return null;
  if (run.now - row.syncedAt < askAgainAfterMs(run.now - row.modifiedAt)) return null;
  if (run.now < (memory.waiting.get(row.externalId)?.until ?? 0)) return null;
  if (run.now < (memory.paused.get(full.toLowerCase()) ?? 0)) return null;
  return { row, full, id };
}

/** Every due run, longest not asked for first. Read in slices, with a pause between them. */
async function dueRuns(run: GhaRun, memory: UnfinishedMemory): Promise<DueRun[]> {
  const due: DueRun[] = [];
  const gone = new Set(memory.waiting.keys());
  let after = "";
  for (;;) {
    const rows = run.ctx.ciRunsAfter({ after, limit: SLICE });
    for (const row of rows) {
      if (
        gone.has(row.externalId) &&
        storedRunIsUnfinished(() => row.metadata, SERVICE_ID, row.externalId)
      ) {
        gone.delete(row.externalId);
      }
      const d = asDue(run, memory, row);
      if (d !== null) due.push(d);
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < SLICE) break;
    after = last.externalId;
    await delay(1);
  }
  for (const externalId of gone) memory.waiting.delete(externalId);
  // One that was asked for without an answer counts as asked, so it does not come before the others.
  const asked = ({ row }: DueRun): number =>
    Math.max(row.syncedAt, memory.waiting.get(row.externalId)?.askedAt ?? 0);
  return due.sort((a, b) => asked(a) - asked(b));
}

/** What one pass has sent, and which repositories it found readable. */
interface Pass {
  asked: number;
  readonly readable: Map<string, boolean>;
}

/** `later`: the pass may not send the request that would settle it. */
type Outcome = "written" | "gone" | "unanswered" | "later";

/** Whether the repository itself is readable now (`null`: no request left to ask); without that a missing run proves nothing. */
async function repoAnswers(run: GhaRun, pass: Pass, full: string): Promise<boolean | null> {
  const key = full.toLowerCase();
  const known = pass.readable.get(key);
  if (known !== undefined) return known;
  if (pass.asked >= REQUESTS_PER_PASS) return null;
  pass.asked += 1;
  const readable = (await tryGithubGet(run, repoUrl(run, full))).status === 200;
  pass.readable.set(key, readable);
  return readable;
}

async function askFor(run: GhaRun, pass: Pass, due: DueRun): Promise<Outcome> {
  pass.asked += 1;
  const answer = await tryGithubGet(run, repoUrl(run, due.full, `/actions/runs/${String(due.id)}`));
  if (answer.status === 404 || answer.status === 410) {
    const readable = await repoAnswers(run, pass, due.full);
    if (readable === null) return "later";
    if (!readable) return "unanswered";
    run.ctx.deleteItemById(due.row.id);
    return "gone";
  }
  const record = answer.ok ? asRecord(answer.json) : undefined;
  if (record === undefined || numberField(record, "id") !== due.id) return "unanswered";
  writeRun(run.ctx, due.full, record, due.id, run.now);
  return "written";
}

/** An unanswered run waits an hour, then twice as long each time, up to a week. */
function putOff(run: GhaRun, memory: UnfinishedMemory, externalId: string): void {
  const failures = (memory.waiting.get(externalId)?.failures ?? 0) + 1;
  const until = run.now + Math.min(WEEK_MS, HOUR_MS * 2 ** (failures - 1));
  memory.waiting.set(externalId, { askedAt: run.now, until, failures });
}

/** Left to the removal, or in a repository that is paused. */
function isHeldBack(
  run: GhaRun,
  memory: UnfinishedMemory,
  leaveOut: ReadonlySet<string>,
  due: DueRun,
): boolean {
  return leaveOut.has(due.full) || run.now < (memory.paused.get(due.full.toLowerCase()) ?? 0);
}

/** Counts a run that was settled; it is waited for no more. */
function noteSettled(
  memory: UnfinishedMemory,
  done: { upserted: number; deleted: number },
  externalId: string,
  outcome: "written" | "gone",
): void {
  memory.waiting.delete(externalId);
  if (outcome === "written") done.upserted += 1;
  else done.deleted += 1;
}

/** Puts the run off, and pauses a repository in which too many of this pass were not answered. */
function noteUnanswered(
  run: GhaRun,
  memory: UnfinishedMemory,
  failures: Map<string, number>,
  due: DueRun,
): void {
  putOff(run, memory, due.row.externalId);
  const key = due.full.toLowerCase();
  const n = (failures.get(key) ?? 0) + 1;
  failures.set(key, n);
  if (n >= FAILURES_PER_REPO) memory.paused.set(key, run.now + HOUR_MS);
}

/**
 * Asks again for stored runs that had not ended. A list only shows the newest runs, so one that ends
 * after it has left the list would stay "running" for ever. `leaveOut`: repositories whose stored runs
 * are being removed, so nothing is asked about a row that goes a moment later.
 */
export async function refreshUnfinishedRuns(
  run: GhaRun,
  memory: UnfinishedMemory,
  leaveOut: ReadonlySet<string>,
): Promise<{ upserted: number; deleted: number }> {
  const done = { upserted: 0, deleted: 0 };
  if (run.limited || (run.ctx.forced !== true && run.now < memory.nextPassAt)) return done;
  memory.nextPassAt = run.now + PASS_EVERY_MS;
  const pass: Pass = { asked: 0, readable: new Map() };
  const failures = new Map<string, number>();
  for (const due of await dueRuns(run, memory)) {
    if (pass.asked >= REQUESTS_PER_PASS) break;
    if (isHeldBack(run, memory, leaveOut, due)) continue;
    const outcome = await askFor(run, pass, due);
    // Told to slow down: that says nothing about this run.
    if (run.limited || outcome === "later") break;
    if (outcome === "unanswered") {
      noteUnanswered(run, memory, failures, due);
      continue;
    }
    noteSettled(memory, done, due.row.externalId, outcome);
  }
  return done;
}

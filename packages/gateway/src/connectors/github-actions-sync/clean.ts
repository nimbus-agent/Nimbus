import { setTimeout as delay } from "node:timers/promises";

import type { StoredCiRun } from "../../index/ci-run-store.ts";
import { asRecord, stringField } from "../unknown-record.ts";
import { type GhaRun, SERVICE_ID } from "./api.ts";
import type { CleanState, GhaCursor } from "./cursor.ts";
import { allOwnPulls } from "./own-pulls.ts";
import { ASK_AGAIN_MS, type Named } from "./routes.ts";

/** Rows in one write transaction. */
const BATCH = 100;
/** Time one run of the sync spends removing. */
const BUDGET_MS = 2_000;
/** Between two transactions, so that another writer gets its turn. */
const PAUSE_MS = 5;
const KEEP_LIST_MS = 600_000;

interface KeepList {
  readonly branches: ReadonlySet<string>;
  readonly shas: ReadonlySet<string>;
}

/** The complete keep lists of this process, by lower-case repository name. */
export type KeepLists = Map<string, { readonly at: number; readonly list: KeepList }>;

async function keepListFor(
  run: GhaRun,
  lists: KeepLists,
  full: string,
  login: string,
): Promise<KeepList | null> {
  const key = full.toLowerCase();
  const held = lists.get(key);
  if (held !== undefined && run.now - held.at < KEEP_LIST_MS) return held.list;
  const pulls = await allOwnPulls(run, full, login);
  if (pulls === null) return null;
  const list: KeepList = {
    branches: new Set([
      ...pulls.map((p) => p.branch),
      ...run.ctx.githubPrBranches(full, run.base.webOrigin),
    ]),
    shas: new Set(pulls.map((p) => p.headSha)),
  };
  lists.set(key, { at: run.now, list });
  return list;
}

/** Only a run that is plainly not on one of the owner's pull requests; anything unclear stays. */
export function isRemovable(
  row: StoredCiRun,
  keep: KeepList,
  since: number,
  webOrigin: string,
): boolean {
  if (row.syncedAt >= since || row.url?.startsWith(`${webOrigin}/`) !== true) return false;
  let meta: Record<string, unknown>;
  try {
    meta = asRecord(JSON.parse(row.metadata ?? "")) ?? {};
  } catch {
    return false;
  }
  const event = stringField(meta, "event");
  if (event === undefined || event === "") return false;
  if (!event.startsWith("pull_request")) return true;
  const branch = stringField(meta, "headBranch");
  if (branch === undefined || branch === "" || keep.branches.has(branch)) return false;
  const sha = stringField(meta, "headSha");
  return sha !== undefined && sha !== "" && !keep.shas.has(sha);
}

/**
 * Decides, once per repository, whether its stored runs are to be looked through. `repos` are all of
 * them, `stored` those that had runs before this run of the sync.
 */
export function decideCleaning(
  run: GhaRun,
  cursor: GhaCursor,
  repos: readonly string[],
  stored: ReadonlySet<string>,
  named: Named,
): void {
  if (named === null) return;
  for (const full of repos) {
    const state = cursor.clean[full];
    if (state === "done" || state === "kept") continue;
    const route = cursor.routes[full.toLowerCase()];
    if (named(full) || (route?.known === true && route.route === "all")) {
      cursor.clean[full] = "kept";
    } else if (state === undefined && route?.known === true) {
      cursor.clean[full] = stored.has(full) ? { after: "", since: run.now } : "done";
    }
  }
}

function cleaningOpen(cursor: GhaCursor): string[] {
  return Object.keys(cursor.clean).filter((full) => typeof cursor.clean[full] === "object");
}

/** Rows go only on what GitHub said in the last hour: an older route could be out of date. */
function saidOwnThisHour(run: GhaRun, cursor: GhaCursor, full: string): boolean {
  const route = cursor.routes[full.toLowerCase()];
  if (route?.known !== true || route.route !== "own") return false;
  return run.now - route.at < ASK_AGAIN_MS;
}

/** One repository until it is done or the time is up. Returns how many rows went. */
async function cleanRepo(
  run: GhaRun,
  cursor: GhaCursor,
  full: string,
  keep: KeepList,
  deadline: number,
): Promise<number> {
  let state: CleanState = cursor.clean[full] ?? "kept";
  let removed = 0;
  while (typeof state === "object" && performance.now() < deadline) {
    const { after, since } = state;
    const rows = run.ctx.ciRunsAfter({ repoFull: full, after, limit: BATCH });
    const gone = rows.filter((r) => isRemovable(r, keep, since, run.base.webOrigin));
    if (gone.length > 0) {
      run.ctx.writeBatch(() => {
        for (const row of gone) run.ctx.deleteItemById(row.id);
      });
      removed += gone.length;
    }
    const last = rows.at(-1);
    state = last === undefined || rows.length < BATCH ? "done" : { after: last.externalId, since };
    cursor.clean[full] = state;
    await delay(PAUSE_MS);
  }
  return removed;
}

/**
 * The one-time removal (owner ruling 2026-12-26): runs of other people's work in repositories the owner
 * cannot write to, from the local database only. A little in each run of the sync. `active`: the
 * repositories where it goes on next time; one where it cannot go on now is not among them.
 */
export async function removeOthersRuns(
  run: GhaRun,
  cursor: GhaCursor,
  lists: KeepLists,
  named: Named,
): Promise<{ removed: number; active: ReadonlySet<string> }> {
  const active = new Set<string>();
  const login = cursor.account?.login;
  // An unreadable config could name any repository.
  if (login === undefined || named === null) return { removed: 0, active };
  const deadline = performance.now() + BUDGET_MS;
  let removed = 0;
  for (const full of cleaningOpen(cursor)) {
    if (run.otherAccount) break;
    if (named(full)) {
      cursor.clean[full] = "kept";
      continue;
    }
    if (!saidOwnThisHour(run, cursor, full)) continue;
    if (performance.now() >= deadline) {
      active.add(full);
      continue;
    }
    const keep = await keepListFor(run, lists, full, login);
    if (keep === null) continue;
    const n = await cleanRepo(run, cursor, full, keep, deadline);
    removed += n;
    if (cursor.clean[full] !== "done") active.add(full);
    run.ctx.logger.info(
      { serviceId: SERVICE_ID, repo: full, removed: n, finished: cursor.clean[full] === "done" },
      "github_actions sync: removed stored runs of other people's work",
    );
  }
  return { removed, active };
}

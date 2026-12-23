/**
 * Reads the application sign-ins of Okta's System Log (I74). A polling request always names a next page and ends on an
 * empty one, so the place in the log is that page's address, saved with what the page said.
 */
import {
  type OktaOrg,
  type OktaPage,
  oktaPageAddress,
  oktaPageOf,
  oktaRequest,
} from "../connectors/okta-read.ts";
import { OKTA_USE_FILTER, useOf } from "./answers.ts";
import type { OktaAccessStore } from "./store.ts";
import { DAY_MS, type OktaAccessRun } from "./types.ts";

const LOG = { path: "/api/v1/logs", name: "the system log" };
export const OKTA_USE_MAX_PAGES = 100;
/** An event can be stored a little after it happened. */
const OVERLAP_MS = 3_600_000;
/** Okta keeps 90 days. */
const REACH_MS = 89 * DAY_MS;
/** Of a stored address: Okta no longer takes it. */
const REFUSED: ReadonlySet<number> = new Set([400, 404, 410]);

export interface LogReader {
  readonly org: OktaOrg;
  readonly store: OktaAccessStore;
  readonly now: () => number;
}

const pageSince = (origin: string, since: number): string =>
  `${origin}${LOG.path}?${new URLSearchParams({
    since: new Date(since).toISOString(),
    sortOrder: "ASCENDING",
    limit: "1000",
    filter: OKTA_USE_FILTER,
  }).toString()}`;

/** The first page of a pass: the stored place, or by time when there is none that Okta still takes. */
async function openLog({ org, store, now }: LogReader, run: OktaAccessRun): Promise<Response> {
  const stored = oktaPageAddress(run.logNext, org.origin, LOG.path);
  if (stored !== null) {
    const res = await oktaRequest(org, stored);
    if (!REFUSED.has(res.status)) return res;
    await res.body?.cancel();
  }
  const since = run.logReadTo === null ? null : run.logReadTo - OVERLAP_MS;
  if (since !== null && now() - since <= REACH_MS) {
    return oktaRequest(org, pageSince(org.origin, since));
  }
  const at = now();
  store.startLog(at);
  return oktaRequest(org, pageSince(org.origin, at));
}

/** Whether the log holds more than one run reads. */
export async function readUses(reader: LogReader, run: OktaAccessRun): Promise<boolean> {
  const { org, store, now } = reader;
  const startedAt = now();
  let res = await openLog(reader, run);
  for (let read = 1; ; read += 1) {
    const { rows, next }: OktaPage = await oktaPageOf(res, org.origin, LOG);
    if (next === null) throw new Error("okta: the system log names no next page of its own");
    const uses = rows.map((row) => useOf(row, now()));
    store.saveLogPage({
      uses: uses.filter((u) => u !== null),
      next,
      coveredFrom: uses.includes(null) ? now() : null,
    });
    if (rows.length === 0) {
      store.logEnded(startedAt);
      return false;
    }
    if (read === OKTA_USE_MAX_PAGES) return true;
    res = await oktaRequest(org, next);
  }
}

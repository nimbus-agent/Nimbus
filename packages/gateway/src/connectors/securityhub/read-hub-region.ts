// One turn of the `securityhub` sync in one Region: everything open from medium up, the worst first, until 2,000 are
// taken. It writes what changed and says which ids it met; what is deleted, the run decides (`securityhub-sync.ts`).

import { itemPrimaryKey } from "../../index/item-key.ts";
import type { SyncContext, SyncRequestFailedError } from "../../sync/types.ts";
import { parseJsonObject } from "../../util/json-object.ts";
import { type HubClient, HubError, type HubPage, type HubQuestion } from "./hub-client.ts";
import { type HubRow, mapHubFinding, SECURITY_HUB_SERVICE_ID } from "./hub-mapping.ts";
import { HUB_SEVERITIES, type HubRegionMemory, type HubSeverity } from "./hub-region-state.ts";

const MAX_TAKEN = 2000;
/** Samples count here too, so that a Region full of them comes to an end. */
const MAX_LOOKED_AT = 3000;
const KINDS = ["misconfig", "vuln"] as const;

/** What `read_region` says when the settings name no Region: it stays the same when the profile's own gets a name. */
export const PROFILE_REGION = "profile";
export const regionKey = (region: string | null): string => region ?? PROFILE_REGION;

export type HubRun = {
  readonly ctx: Pick<SyncContext, "itemMetadata" | "writeBatch" | "upsertItem">;
  readonly client: HubClient;
  readonly nowMs: number;
  /** The `read_region` of every Region in the settings. */
  readonly configured: ReadonlySet<string>;
};

export type HubTurn = {
  readonly after: HubRegionMemory;
  /** Why the turn ended early. */
  readonly error: SyncRequestFailedError | null;
  readonly stored: number;
  /** The findings that are there, the unreadable ones among them. */
  readonly ids: ReadonlySet<string>;
};

type Tally = {
  readonly ids: Set<string>;
  lookedAt: number;
  /** Unreadable ones nobody can name. */
  nameless: number;
  unreadable: number;
  stored: number;
};

/** What makes two versions of a finding different. That it was only checked again is no change. */
function contentOf(metadata: Record<string, unknown>): string {
  const { updated_ms: _checkedAgain, ...content } = metadata;
  return JSON.stringify(content);
}

/** The row to write, or null when the index holds it already. */
function changed({ ctx, configured }: HubRun, row: HubRow): HubRow | null {
  const json = ctx.itemMetadata(itemPrimaryKey(SECURITY_HUB_SERVICE_ID, row.externalId));
  const stored = json === null ? undefined : parseJsonObject(json);
  if (stored === undefined || stored === null) return row;
  // Two Regions can return the same finding, when one collects the other. The first one keeps it.
  const { read_region: before } = stored;
  const keeps = typeof before === "string" && configured.has(before);
  const metadata = keeps ? { ...row.metadata, read_region: before } : row.metadata;
  return contentOf(stored) === contentOf(metadata) ? null : { ...row, metadata };
}

const isFull = ({ ids, nameless, lookedAt }: Tally): boolean =>
  ids.size + nameless >= MAX_TAKEN || lookedAt >= MAX_LOOKED_AT;

/** False when the Region's turn is over before the page is. */
function takePage(run: HubRun, region: string | null, page: HubPage, tally: Tally): boolean {
  const rows: HubRow[] = [];
  let whole = true;
  for (const raw of page.findings) {
    const mapped = mapHubFinding(raw, { nowMs: run.nowMs, readRegion: regionKey(region) });
    if (mapped.kind !== "sample" && mapped.id !== null && tally.ids.has(mapped.id)) continue;
    if (isFull(tally)) {
      whole = false;
      break;
    }
    tally.lookedAt += 1;
    if (mapped.kind === "sample") continue;
    if (mapped.id === null) tally.nameless += 1;
    else tally.ids.add(mapped.id);
    if (mapped.kind === "unreadable") tally.unreadable += 1;
    else rows.push(mapped.row);
  }
  run.ctx.writeBatch(() => {
    for (const row of rows) {
      const write = changed(run, row);
      if (write === null) continue;
      run.ctx.upsertItem(write);
      tally.stored += 1;
    }
  });
  return whole;
}

/** Whether every finding the question asks for was taken. */
async function readQuestion(
  run: HubRun,
  region: string | null,
  question: HubQuestion,
  tally: Tally,
): Promise<boolean> {
  let token: string | null = null;
  do {
    const page: HubPage = await run.client.findings(region, question, token);
    if (!takePage(run, region, page, tally)) return false;
    if (page.next.kind === "damaged") throw page.next.error;
    if (page.next.kind === "none") return true;
    ({ token } = page.next);
  } while (!isFull(tally));
  return false;
}

async function readSeverities(
  run: HubRun,
  region: string | null,
  tally: Tally,
): Promise<{ readonly cut: boolean; readonly lowestWhole: HubSeverity | null }> {
  let lowestWhole: HubSeverity | null = null;
  for (const severity of HUB_SEVERITIES) {
    for (const kind of KINDS) {
      const whole = await readQuestion(run, region, { severity, kind }, tally);
      if (!whole) return { cut: true, lowestWhole };
    }
    lowestWhole = severity;
  }
  return { cut: false, lowestWhole };
}

export async function readHubRegion(run: HubRun, before: HubRegionMemory): Promise<HubTurn> {
  const { nowMs } = run;
  const { region, name } = before;
  const tally: Tally = { ids: new Set(), lookedAt: 0, nameless: 0, unreadable: 0, stored: 0 };
  const end = (after: HubRegionMemory, error: SyncRequestFailedError | null): HubTurn => ({
    after,
    error,
    stored: tally.stored,
    ids: tally.ids,
  });
  try {
    const { cut, lowestWhole } = await readSeverities(run, region, tally);
    const { unreadable } = tally;
    const readable = unreadable > 0 ? "unreadable" : "read";
    const state = cut ? "cut" : readable;
    const at = { readMs: nowMs, attemptMs: nowMs };
    return end({ region, name, state, lowestWhole, unreadable, ...at }, null);
  } catch (e) {
    if (!(e instanceof HubError)) throw e;
    const after = { ...before, state: e.state, attemptMs: nowMs };
    return end(after, e.state === "not_enabled" ? null : e.error);
  }
}

/** The morning briefing's open pull requests and tickets. */

import type { Database } from "bun:sqlite";
import {
  classifyDue,
  type DueClass,
  type DueService,
  dueInstant,
} from "../../briefing/briefing-due.ts";
import {
  type DueKind,
  effectiveDueKind,
  SNAPSHOT_SERVICES,
  trackerFor,
} from "../../trackers/registry.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import { parseJsonObject } from "../../util/json-object.ts";
import { type Meta, numOf, strOf } from "./briefing-meta.ts";
import type { BriefingDay } from "./briefing-types.ts";

const CI_SCAN_CAP = 5_000;

// ---- reviews ------------------------------------------------------------------------------------

export type PrEntry = {
  readonly itemId: string;
  readonly title: string;
  readonly url: string | null;
  readonly repo: string | null;
  readonly number: number | null;
  readonly branch: string | null;
  /** The newest CI conclusion for the same repo and branch, or `null` when unknown. */
  readonly ci: string | null;
};

export type ReviewsResult = {
  readonly requested: readonly PrEntry[];
  readonly authored: readonly PrEntry[];
  readonly noBranchCount: number;
  readonly unreadable: number;
};

type PrRow = {
  id: string;
  title: string;
  url: string | null;
  modified_at: number;
  metadata: string | null;
};

/** Azure Pipelines keeps a GitHub repository's name as it was written when the pipeline was made. */
const branchKey = (repo: string, branch: string): string => `${repo.toLowerCase()}\u0000${branch}`;

/**
 * Azure DevOps stores the builds of every project: only those of my pull requests' repositories, or the limit is used
 * up by others.
 */
function ciConclusions(db: Database): Map<string, string> {
  const rows = db
    .query(
      `SELECT metadata FROM item
        WHERE type = 'ci_run' AND (service != 'azure_devops' OR
              CASE WHEN json_valid(metadata) THEN LOWER(json_extract(metadata, '$.repo')) IN (
                SELECT CASE WHEN json_valid(i.metadata) THEN LOWER(json_extract(i.metadata, '$.repo')) END
                  FROM work_snapshot w JOIN item i ON i.id = w.item_id
                 WHERE w.service = 'github' AND i.type = 'pr') END)
        ORDER BY modified_at DESC, id LIMIT ?`,
    )
    .all(CI_SCAN_CAP) as Array<{ metadata: string | null }>;
  const out = new Map<string, string>();
  for (const r of rows) {
    const meta = parseJsonObject(r.metadata);
    if (meta === null) continue;
    // lane-census: scope=ci_run
    const repo = strOf(meta["repo"]);
    // lane-census: scope=ci_run
    const branch = strOf(meta["branch"]);
    // lane-census: scope=ci_run
    const conclusion = strOf(meta["conclusion"]);
    if (repo === null || branch === null || conclusion === null) continue;
    const key = branchKey(repo, branch);
    if (!out.has(key)) out.set(key, conclusion);
  }
  return out;
}

function listOpenPrs(
  db: Database,
  relation: "review_requested" | "authored_open",
  ci: ReadonlyMap<string, string> | null,
  acc: { unreadable: number; noBranch: number },
): PrEntry[] {
  const rows = db
    .query(
      `SELECT i.id, i.title, i.url, i.modified_at, i.metadata
         FROM work_snapshot w JOIN item i ON i.id = w.item_id
        WHERE w.service = 'github' AND w.relation = ? AND i.type = 'pr'
        ORDER BY i.modified_at DESC, i.id`,
    )
    .all(relation) as PrRow[];
  const out: PrEntry[] = [];
  for (const r of rows) {
    const meta = parseJsonObject(r.metadata);
    if (meta === null) {
      acc.unreadable += 1;
      continue;
    }
    // lane-census: scope=pr service=github
    const state = strOf(meta["state"]);
    if (state === "merged" || state === "closed") continue;
    // lane-census: scope=pr service=github
    const repo = strOf(meta["repo"]);
    // lane-census: scope=pr service=github
    const branch = strOf(meta["branch"]);
    // lane-census: scope=pr service=github
    const number = numOf(meta["number"]);
    let conclusion: string | null = null;
    if (ci !== null) {
      if (repo !== null && branch !== null) conclusion = ci.get(branchKey(repo, branch)) ?? null;
      else acc.noBranch += 1;
    }
    out.push({ itemId: r.id, title: r.title, url: r.url, repo, number, branch, ci: conclusion });
  }
  return out;
}

export function selectReviews(db: Database): ReviewsResult {
  const acc = { unreadable: 0, noBranch: 0 };
  const requested = listOpenPrs(db, "review_requested", null, acc);
  const authored = listOpenPrs(db, "authored_open", ciConclusions(db), acc);
  return { requested, authored, noBranchCount: acc.noBranch, unreadable: acc.unreadable };
}

// ---- tickets ------------------------------------------------------------------------------------

/**
 * Whether an assigned item is still open. A Jira or Linear item is open unless its category is
 * `done` or `canceled` (a missing or `unknown` category counts as open: fail toward showing); a
 * GitHub issue is open unless it reads `closed`.
 */
export function isOpenTicket(service: DueService, meta: Meta): boolean {
  if (trackerFor(service)?.open === "state") {
    // lane-census: scope=issue service=github
    return strOf(meta["state"]) !== "closed";
  }
  // lane-census: scope=issue service=jira,linear
  const category = strOf(meta["status_category"]);
  return category !== "done" && category !== "canceled";
}

/** `due_at_ms` of a ticket row, or `null`. */
export function ticketDueAt(meta: Meta): number | null {
  // lane-census: scope=issue service=jira,linear,github
  return numOf(meta["due_at_ms"]);
}

export type TicketEntry = {
  readonly itemId: string;
  readonly service: DueService;
  readonly title: string;
  readonly url: string | null;
  readonly dueInstantMs: number;
  /** Says whether `dueInstantMs` is a moment to print, or the end of a day. */
  readonly dueKind: DueKind;
  readonly due: Exclude<DueClass, "later">;
};

export type TicketsResult = {
  readonly overdue: readonly TicketEntry[];
  readonly today: readonly TicketEntry[];
  readonly otherOpen: number;
  readonly unreadable: number;
  /** Per service: how many snapshot rows exist and the newest `captured_at` among them. */
  readonly snapshots: ReadonlyArray<{
    readonly service: DueService;
    readonly rows: number;
    readonly capturedAtMs: number | null;
  }>;
};

type TicketRow = {
  id: string;
  service: string;
  title: string;
  url: string | null;
  metadata: string | null;
  captured_at: number;
};

function byDueThenId(a: TicketEntry, b: TicketEntry): number {
  return a.dueInstantMs - b.dueInstantMs || codeUnitCompare(a.itemId, b.itemId);
}

export function selectTickets(
  db: Database,
  tz: string,
  day: BriefingDay,
  nowMs: number,
): TicketsResult {
  const rows = db
    .query(
      `SELECT i.id, i.service, i.title, i.url, i.metadata, w.captured_at
         FROM work_snapshot w JOIN item i ON i.id = w.item_id
        WHERE w.relation = 'assigned' AND w.service IN (${SNAPSHOT_SERVICES.map(() => "?").join(",")})
          AND i.type = 'issue'`,
    )
    .all(...SNAPSHOT_SERVICES) as TicketRow[];
  const overdue: TicketEntry[] = [];
  const today: TicketEntry[] = [];
  let otherOpen = 0;
  let unreadable = 0;
  const snap = new Map<DueService, { rows: number; capturedAtMs: number | null }>(
    SNAPSHOT_SERVICES.map((s) => [s, { rows: 0, capturedAtMs: null }]),
  );
  for (const r of rows) {
    const service = r.service as DueService;
    const s = snap.get(service);
    if (s !== undefined) {
      s.rows += 1;
      s.capturedAtMs = Math.max(s.capturedAtMs ?? 0, r.captured_at);
    }
    const meta = parseJsonObject(r.metadata);
    if (meta === null) {
      unreadable += 1;
      continue;
    }
    if (!isOpenTicket(service, meta)) continue;
    const dueAt = ticketDueAt(meta);
    if (dueAt === null) {
      otherOpen += 1;
      continue;
    }
    const dueKind = effectiveDueKind(service, meta);
    const dueInstantMs = dueInstant(dueKind, dueAt, tz);
    const due = classifyDue(dueInstantMs, nowMs, day.endMs);
    if (due === "later") {
      otherOpen += 1;
      continue;
    }
    const entry: TicketEntry = {
      itemId: r.id,
      service,
      title: r.title,
      url: r.url,
      dueInstantMs,
      dueKind,
      due,
    };
    (due === "overdue" ? overdue : today).push(entry);
  }
  return {
    overdue: overdue.toSorted(byDueThenId),
    today: today.toSorted(byDueThenId),
    otherOpen,
    unreadable,
    snapshots: SNAPSHOT_SERVICES.map((service) => ({
      service,
      rows: snap.get(service)?.rows ?? 0,
      capturedAtMs: snap.get(service)?.capturedAtMs ?? null,
    })),
  };
}

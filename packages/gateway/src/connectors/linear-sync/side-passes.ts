// The passes that ride along with a Linear sync: the open-work snapshot and the project list.

import type { SyncContext } from "../../sync/types.ts";
import {
  applySnapshot,
  type SnapshotFetch,
  snapshotDue,
  snapshotIntervalMs,
} from "../_lib/work-snapshot-run.ts";
import {
  type FetchProjectsPage,
  PROJECTS_INTERVAL_MS,
  PROJECTS_QUERY,
  runLinearProjectsPass,
} from "../linear-projects.ts";
import { asRecord, stringField } from "../unknown-record.ts";
import { linearPost, linearRequireData } from "./api.ts";
import { SERVICE_ID } from "./base.ts";
import { linearUpsertIssueNodes } from "./issue-row.ts";
import { SNAPSHOT_QUERY } from "./queries.ts";

const SNAPSHOT_MAX_PAGES = 3;

type SnapshotConnection = {
  nodes: ReadonlyArray<Record<string, unknown>>;
  hasNextPage: boolean;
  endCursor: string | null;
};

/** `data.viewer.assignedIssues`, or a thrown error (so the snapshot is kept) when the shape is off. */
function parseSnapshotConnection(data: unknown): SnapshotConnection {
  const viewer = asRecord(asRecord(data)?.["viewer"]);
  const conn = asRecord(viewer?.["assignedIssues"]);
  const nodes = conn?.["nodes"];
  const pageInfo = asRecord(conn?.["pageInfo"]);
  if (conn === undefined || !Array.isArray(nodes) || pageInfo === undefined) {
    throw new Error("Linear snapshot: unexpected response shape");
  }
  const hasNextPage = pageInfo["hasNextPage"];
  if (typeof hasNextPage !== "boolean") {
    throw new TypeError("Linear snapshot: pageInfo.hasNextPage is not a boolean");
  }
  const end = pageInfo["endCursor"];
  if (hasNextPage && (typeof end !== "string" || end === "")) {
    throw new TypeError("Linear snapshot: hasNextPage without an endCursor");
  }
  return {
    nodes: nodes as ReadonlyArray<Record<string, unknown>>,
    hasNextPage,
    endCursor: typeof end === "string" && end !== "" ? end : null,
  };
}

/**
 * Pages "my open work" (at most 3 x 100) and indexes every member WITHOUT touching the incremental
 * `since` mark. A failing request throws (a kept snapshot); more pages than the cap is `capped`.
 */
async function linearSnapshotAssigned(
  ctx: SyncContext,
  apiKey: string,
  signal: AbortSignal,
): Promise<SnapshotFetch> {
  const identifiers: string[] = [];
  let after: string | null = null;
  for (let page = 0; page < SNAPSHOT_MAX_PAGES; page += 1) {
    await ctx.rateLimiter.acquire("linear");
    const res = await linearPost(
      apiKey,
      JSON.stringify({ query: SNAPSHOT_QUERY, variables: after === null ? {} : { after } }),
      signal,
    );
    const conn = parseSnapshotConnection(linearRequireData(ctx, res));
    ctx.writeBatch(() => {
      linearUpsertIssueNodes(ctx, conn.nodes, "");
    });
    for (const node of conn.nodes) {
      const row = asRecord(node);
      const identifier = row === undefined ? undefined : stringField(row, "identifier");
      if (identifier !== undefined && stringField(row ?? {}, "id") !== undefined) {
        identifiers.push(identifier);
      }
    }
    if (!conn.hasNextPage || conn.endCursor === null) {
      return { kind: "complete", externalIds: identifiers, capped: false };
    }
    after = conn.endCursor;
  }
  return { kind: "complete", externalIds: identifiers, capped: true };
}

/** Runs the snapshot when due; returns the cursor's new `snapAt` (an ATTEMPT, so a failing provider retries once per interval). */
export async function linearSnapshotIfDue(
  ctx: SyncContext,
  apiKey: string,
  prevSnapAt: number | undefined,
  options: LinearSyncableOptions,
): Promise<number | undefined> {
  const now = Date.now();
  if (
    !snapshotDue(
      prevSnapAt ?? null,
      now,
      snapshotIntervalMs(options.snapshotIntervalMinutes?.()),
      ctx.forced,
    )
  ) {
    return prevSnapAt;
  }
  await applySnapshot(
    ctx,
    SERVICE_ID,
    "assigned",
    (signal) => linearSnapshotAssigned(ctx, apiKey, signal),
    options.snapshotTimeoutMs,
  );
  return now;
}

/**
 * Lists every project (best effort, never throws) when due; returns the new `projAt`, an ATTEMPT time
 * so a failing provider is retried once per interval. Rides the issue sync's rate limiter and key.
 */
export async function linearProjectsIfDue(
  ctx: SyncContext,
  apiKey: string,
  prevProjAt: number | undefined,
): Promise<number> {
  const now = Date.now();
  if (prevProjAt !== undefined && now - prevProjAt < PROJECTS_INTERVAL_MS && now >= prevProjAt) {
    return prevProjAt;
  }
  const fetchPage: FetchProjectsPage = async (after, signal) => {
    // The FIRST page never waits on the limiter (a 429 earlier in this sync penalises it for a
    // minute): a pass that cannot take a token stops, writes nothing and deletes nothing. Later pages
    // wait for a token as the issue loop does (the pass's own time budget bounds the whole listing).
    if (after === null) {
      if (!(await ctx.rateLimiter.tryAcquire("linear"))) {
        throw new Error("Linear projects: rate limited, retrying next interval");
      }
    } else {
      await ctx.rateLimiter.acquire("linear");
    }
    const res = await linearPost(
      apiKey,
      JSON.stringify({ query: PROJECTS_QUERY, variables: after === null ? {} : { after } }),
      signal,
    );
    return linearRequireData(ctx, res);
  };
  await runLinearProjectsPass(ctx, fetchPage);
  return now;
}

export type LinearSyncableOptions = {
  ensureLinearMcpRunning: () => Promise<void>;
  /** `[briefing] snapshot_interval_minutes`, read per sync so an edit applies without a restart. */
  snapshotIntervalMinutes?: () => number;
  /** Deadline of one snapshot attempt; absent is `SNAPSHOT_FETCH_TIMEOUT_MS` (tests inject a short one). */
  snapshotTimeoutMs?: number;
};

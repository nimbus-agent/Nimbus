/** The issue queries of one batch of projects, split when a batch is too large to read. */
import { requestFailed } from "../sync/request-failed.ts";
import type { SyncContext } from "../sync/types.ts";
import type { FetchOutcome } from "./_lib/fetch-outcome.ts";
import { upsertMapped } from "./_lib/paginated-sync.ts";
import { mapSonarIssueToItem } from "./sonarqube-issue-mapping.ts";
import {
  MAX_PAGES,
  PAGE_SIZE,
  pagingTotal,
  RESULT_CAP,
  type Truncation,
} from "./sonarqube-limits.ts";
import { type StrayIds, sweepIssues, WalkTally } from "./sonarqube-sweep.ts";
import { asRecord } from "./unknown-record.ts";

interface IssueQuery {
  readonly types: string;
  readonly statuses: string;
}

/**
 * Two queries per batch, each with its own page cap so resolved volume can never push an open issue off
 * the end: every open issue, then the resolved/closed VULNERABILITY issues, whose `resolution`
 * (false-positive, wontfix, fixed) is what the security findings store reads. In this order: a
 * vulnerability resolved between the two is then in the second answer, and is written last as resolved.
 */
const OPEN_QUERY: IssueQuery = {
  types: "BUG,VULNERABILITY,CODE_SMELL",
  statuses: "OPEN,CONFIRMED,REOPENED",
};
const RESOLVED_QUERY: IssueQuery = { types: "VULNERABILITY", statuses: "RESOLVED,CLOSED" };

export interface IssueRun {
  readonly ctx: SyncContext;
  readonly base: string;
  readonly organization: string;
  readonly now: number;
  readonly strays: StrayIds;
  readonly truncation: Truncation;
  /** A GET of `<base><path>` with the connector's credentials. */
  readonly get: (path: string) => Promise<FetchOutcome>;
}

export interface IssueOutcome {
  readonly upserted: number;
  readonly deleted: number;
  readonly bytes: number;
}

/** `seen`: the keys the query returned, or null when the walk was not complete. */
interface IssueWalk {
  readonly upserted: number;
  readonly bytes: number;
  readonly seen: string[] | null;
}

/** The first page said the batch is past the cap; nothing of it was written. */
interface TooLarge {
  readonly tooLarge: true;
  readonly bytes: number;
}

function extractIssues(parsed: unknown): unknown[] {
  const issues = asRecord(parsed)?.["issues"];
  return Array.isArray(issues) ? issues : [];
}

/** Reads and stores every page of one query. A request that fails, fails the run. */
async function walkIssueQuery(
  run: IssueRun,
  projectKeys: readonly string[],
  query: IssueQuery,
  scmUrls: ReadonlyMap<string, string>,
): Promise<IssueWalk | TooLarge> {
  const tally = new WalkTally("issues");
  const onlyProject = projectKeys.length === 1 ? projectKeys[0] : undefined;
  let upserted = 0;
  let bytes = 0;
  let total = 0;
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const params = new URLSearchParams({
      componentKeys: projectKeys.join(","),
      types: query.types,
      statuses: query.statuses,
      ps: String(PAGE_SIZE),
      p: String(page),
    });
    const outcome = await run.get(`/api/issues/search?${params.toString()}`);
    bytes += outcome.bytes;
    if (outcome.kind !== "ok") {
      throw requestFailed("sonarqube issues", outcome);
    }
    total = pagingTotal(asRecord(outcome.parsed)?.["paging"]);
    if (page === 1 && onlyProject === undefined && total > RESULT_CAP) {
      return { tooLarge: true, bytes };
    }
    tally.page(outcome.parsed);
    const issues = extractIssues(outcome.parsed);
    upserted += upsertSonarIssues(run, issues, projectKeys, scmUrls);
    if (issues.length < PAGE_SIZE || page * PAGE_SIZE >= total) {
      break;
    }
  }
  // The last page's total: one project can grow past the cap while it is read.
  if (onlyProject !== undefined) {
    run.truncation.check("project_issue_limit", total, onlyProject);
  }
  return { upserted, bytes, seen: tally.completeKeys() };
}

function upsertSonarIssues(
  run: IssueRun,
  issues: readonly unknown[],
  requestedProjectKeys: readonly string[],
  scmUrlByProjectKey: ReadonlyMap<string, string>,
): number {
  return upsertMapped(run.ctx, issues, (issue) => {
    const row = mapSonarIssueToItem(issue, {
      baseUrl: run.base,
      organization: run.organization,
      syncedAt: run.now,
      requestedProjectKeys,
      scmUrlByProjectKey,
    });
    run.strays.note(run.strays.issues, row);
    return row;
  });
}

function halves(keys: readonly string[]): [string[], string[]] {
  const middle = Math.ceil(keys.length / 2);
  return [keys.slice(0, middle), keys.slice(middle)];
}

function sum(a: IssueOutcome, b: IssueOutcome, bytes: number): IssueOutcome {
  return {
    upserted: a.upserted + b.upserted,
    deleted: a.deleted + b.deleted,
    bytes: a.bytes + b.bytes + bytes,
  };
}

/** The resolved query and then the sweep, which needs both queries complete. */
async function readResolvedAndSweep(
  run: IssueRun,
  projectKeys: readonly string[],
  openSeen: readonly string[] | null,
  scmUrls: ReadonlyMap<string, string>,
): Promise<IssueOutcome> {
  const walk = await walkIssueQuery(run, projectKeys, RESOLVED_QUERY, scmUrls);
  if ("tooLarge" in walk) {
    // Only this query is halved: the open keys of the whole batch are already known.
    const [first, second] = halves(projectKeys);
    const a = await readResolvedAndSweep(run, first, openSeen, scmUrls);
    const b = await readResolvedAndSweep(run, second, openSeen, scmUrls);
    return sum(a, b, walk.bytes);
  }
  const deleted =
    openSeen === null || walk.seen === null
      ? 0
      : sweepIssues(run.ctx, projectKeys, [...openSeen, ...walk.seen]);
  return { upserted: walk.upserted, deleted, bytes: walk.bytes };
}

/** Indexes the issues of a batch and removes the open ones SonarQube no longer lists. */
export async function syncBatchIssues(
  run: IssueRun,
  projectKeys: readonly string[],
  scmUrls: ReadonlyMap<string, string>,
): Promise<IssueOutcome> {
  const open = await walkIssueQuery(run, projectKeys, OPEN_QUERY, scmUrls);
  if ("tooLarge" in open) {
    const [first, second] = halves(projectKeys);
    const a = await syncBatchIssues(run, first, scmUrls);
    const b = await syncBatchIssues(run, second, scmUrls);
    return sum(a, b, open.bytes);
  }
  const resolved = await readResolvedAndSweep(run, projectKeys, open.seen, scmUrls);
  return {
    upserted: open.upserted + resolved.upserted,
    deleted: resolved.deleted,
    bytes: open.bytes + resolved.bytes,
  };
}

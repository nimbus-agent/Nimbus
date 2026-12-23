// Phase 12 slice 3 (T6/T7): one Trivy sync pass. Discover the repositories and their forge URNs,
// then hold the runner for the whole pass (database update, then one scan per repository through
// the SESSION; the runner's own methods would refuse inside `exclusive`), then write in one batch:
//  - a repository whose report was read and mapped has its findings upserted and every other
//    finding of that repository deleted, unless its report hit the finding cap or had malformed
//    entries (then it is not the repository's whole set: upserts only);
//  - a repository whose scan failed, timed out, was over a cap or was unparseable keeps its items;
//  - findings of repositories not discovered this pass are deleted only when the pass completed (not
//    stopped), both root sources were read without error, at least one root resolved, discovery was
//    not truncated, every configured and registered root exists, and the walk met no read error.
//    Findings under a root that yielded no repository at all (an empty mount point) are spared too.
//    Otherwise an unreadable config, an unmounted disk or a crash would erase what it never re-scanned.
// A pass that `connector remove trivy` aborted writes nothing at all (the removal deletes the items).
import { isAbsolute, relative, sep } from "node:path";
import type { SyncContext, SyncResult } from "../../sync/types.ts";
import {
  TRIVY_PASS_ABORTED,
  type TrivyDbUpdateResult,
  type TrivyRunner,
  type TrivySession,
} from "../lazy-mesh/trivy-runner.ts";
import {
  discoverTrivyRepos,
  type TrivyDiscovery,
  type TrivyDiscoveryOptions,
  type TrivyRootInputs,
  trivyRepoUrn,
} from "./trivy-discovery.ts";
import {
  mapTrivyReport,
  TRIVY_ITEM_TYPE,
  TRIVY_MAX_FINDINGS_PER_REPO,
  type TrivyFinding,
  type TrivyMapResult,
  type TrivyRepoRef,
} from "./trivy-mapping.ts";
import { encodeTrivyRepoReads } from "./trivy-read-repos.ts";

export const TRIVY_PASS_SERVICE_ID = "trivy";
const REPO_PATH_KEY = "repo_path";
const FINDING_CAP = "finding cap";

export interface TrivyPassDeps {
  readonly runner: Pick<TrivyRunner, "exclusive" | "isStopping">;
  /** The `mergeRoots` inputs: `[[filesystem.roots]]` and the registered roots. */
  readonly roots: () => TrivyRootInputs;
  /** The chosen remote's URL (production: `remoteUrlOf`); it can carry a token and is never kept. */
  readonly remoteUrl: (repo: string) => Promise<string | null>;
  readonly discovery?: TrivyDiscoveryOptions;
  readonly maxFindingsPerRepo?: number;
  readonly now?: () => number;
  /**
   * Whether `connector remove trivy` ran since the syncable was registered (set by the syncable,
   * never cleared). Asked at the lock entry and before the write, so a pass that waited on the rate
   * limiter or the remote lookup while the removal ran neither scans nor writes.
   */
  readonly removed?: () => boolean;
}

interface RepoScan {
  readonly repo: TrivyRepoRef;
  readonly result: TrivyMapResult;
}

interface ScanOutcome {
  readonly database: TrivyDbUpdateResult;
  readonly scans: readonly RepoScan[];
  /** The session's abort flag (`connector remove trivy`), asked again right before the write. */
  readonly aborted: () => boolean;
}

async function attachUrns(
  repos: readonly string[],
  remoteUrl: TrivyPassDeps["remoteUrl"],
): Promise<TrivyRepoRef[]> {
  const out: TrivyRepoRef[] = [];
  for (const path of repos) out.push({ path, urn: await trivyRepoUrn(path, remoteUrl) });
  return out;
}

const ABORTED_DATABASE: TrivyDbUpdateResult = {
  outcome: "failed",
  databaseReady: false,
  reason: TRIVY_PASS_ABORTED,
};

/** Runs inside `exclusive`: the database update, then each repository until the runner stops. */
async function scanAll(
  s: TrivySession,
  repos: readonly TrivyRepoRef[],
  deps: TrivyPassDeps,
): Promise<ScanOutcome> {
  const scans: RepoScan[] = [];
  const aborted = (): boolean => s.isAborted() || deps.removed?.() === true;
  // A pass that entered the lock after a removal (it waited on the limiter or the remote lookup
  // under an older registration) downloads and scans nothing.
  if (aborted()) return { database: ABORTED_DATABASE, scans, aborted };
  const database = await s.updateDatabase();
  if (!database.databaseReady) return { database, scans, aborted };
  const max = deps.maxFindingsPerRepo ?? TRIVY_MAX_FINDINGS_PER_REPO;
  for (const repo of repos) {
    if (deps.runner.isStopping() || aborted()) break;
    const scanned = await s.scan(repo.path);
    const result: TrivyMapResult = scanned.ok
      ? mapTrivyReport(scanned.report, repo, max)
      : { ok: false, reason: scanned.reason };
    scans.push({ repo, result });
  }
  return { database, scans, aborted };
}

/** Why findings of undiscovered repositories must stay this pass, or null when they may go. */
function orphanRefusal(
  inputs: TrivyRootInputs,
  discovery: TrivyDiscovery,
  stopped: boolean,
): string | null {
  if (stopped) return "the pass was stopped";
  if (inputs.readError !== undefined) return "the filesystem roots could not be read";
  if (discovery.resolvedRoots === 0) return "no filesystem root resolved";
  // A repository cut short by the finding cap is still in `discovery.repos`, so the orphan sweep
  // spares it: the cap gates only that repository's own replace, never this sweep.
  if (discovery.truncated !== undefined) return `discovery was truncated (${discovery.truncated})`;
  if (discovery.missingRoots > 0) return "a configured or registered root is missing";
  if (discovery.readErrors > 0) return "a directory under a root could not be read";
  return null;
}

function upsertFinding(ctx: SyncContext, f: TrivyFinding, now: number): void {
  ctx.upsertItem({
    service: TRIVY_PASS_SERVICE_ID,
    type: TRIVY_ITEM_TYPE,
    externalId: f.externalId,
    title: f.title,
    body: "",
    url: null,
    canonicalUrl: null,
    modifiedAt: now,
    authorId: null,
    metadata: { ...f.metadata },
    pinned: false,
    syncedAt: now,
  });
}

interface WriteTotals {
  upserted: number;
  deleted: number;
}

/**
 * One repository's upserts, then its replace. The replace is skipped when the report was cut by
 * the cap or had malformed entries: either way it is not the repository's whole finding set.
 */
function writeRepo(ctx: SyncContext, scan: RepoScan, now: number, totals: WriteTotals): void {
  if (!scan.result.ok) return;
  for (const f of scan.result.findings) upsertFinding(ctx, f, now);
  totals.upserted += scan.result.findings.length;
  if (!isWhole(scan.result)) return;
  totals.deleted += ctx.replaceItemSet(
    TRIVY_ITEM_TYPE,
    scan.result.findings.map((f) => f.externalId),
    { metadataIn: { key: REPO_PATH_KEY, values: [scan.repo.path] } },
  );
}

function writeAll(
  ctx: SyncContext,
  discovery: TrivyDiscovery,
  scans: readonly RepoScan[],
  refusal: string | null,
  now: number,
): WriteTotals {
  return ctx.writeBatch(() => {
    const totals: WriteTotals = { upserted: 0, deleted: 0 };
    for (const scan of scans) writeRepo(ctx, scan, now, totals);
    if (refusal === null) {
      const spared = [...discovery.repos, ...indexedUnderEmptyRoots(ctx, discovery.emptyRoots)];
      totals.deleted += ctx.replaceItemSet(TRIVY_ITEM_TYPE, [], {
        metadataNotIn: { key: REPO_PATH_KEY, values: spared },
      });
    }
    return totals;
  });
}

/** Whether `path` is `root` or below it (`relative` compares case-insensitively on Windows). */
function isUnder(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The indexed repository paths under a root that yielded no repository this pass. Such a root is
 * suspect (an unmounted disk leaves its mount point behind), so its findings stay until it yields a
 * repository again or the owner removes the connector.
 */
function indexedUnderEmptyRoots(ctx: SyncContext, emptyRoots: readonly string[]): string[] {
  if (emptyRoots.length === 0) return [];
  return ctx
    .listIndexedMetadataValues(TRIVY_PASS_SERVICE_ID, REPO_PATH_KEY)
    .filter((p) => emptyRoots.some((root) => isUnder(p, root)));
}

function failuresOf(scans: readonly RepoScan[]): string[] {
  const out: string[] = [];
  for (const s of scans) if (!s.result.ok) out.push(s.result.reason);
  return out;
}

function report(
  ctx: SyncContext,
  outcome: ScanOutcome,
  refusal: string | null,
  failures: readonly string[],
): void {
  const log = { serviceId: TRIVY_PASS_SERVICE_ID };
  if (outcome.database.outcome === "failed") {
    ctx.logger.warn(
      { ...log, reason: outcome.database.reason },
      "trivy: scanned with a stale database",
    );
  }
  if (refusal !== null)
    ctx.logger.warn({ ...log, reason: refusal }, "trivy: vanished repositories kept");
  if (failures.length > 0) {
    ctx.logger.warn(
      { ...log, failed: failures.length, reasons: [...new Set(failures)] },
      "trivy: scans failed",
    );
  }
}

function truncationOf(discovery: TrivyDiscovery, scans: readonly RepoScan[]): string | undefined {
  if (discovery.truncated !== undefined) return discovery.truncated;
  return scans.some((s) => s.result.ok && s.result.capped) ? FINDING_CAP : undefined;
}

function skippedOf(scans: readonly RepoScan[]): number {
  let n = 0;
  for (const s of scans) if (s.result.ok) n += s.result.skipped;
  return n;
}

/** Whether a scan gave the repository's whole finding set. */
const isWhole = (r: TrivyMapResult): boolean => r.ok && !r.capped && r.skipped === 0;

/** Every discovered repository, with whether this pass read it whole; one a stop left unscanned was not. */
function repoReads(repos: readonly TrivyRepoRef[], scans: readonly RepoScan[]): string {
  const whole = new Set(scans.filter((s) => isWhole(s.result)).map((s) => s.repo.path));
  return encodeTrivyRepoReads(
    repos.map((r) => ({
      name: r.urn ?? `${TRIVY_PASS_SERVICE_ID}:${r.path}`,
      whole: whole.has(r.path),
    })),
  );
}

/** A pass that wrote nothing because the connector is being removed (the scheduler discards it). */
export function trivyAbortedResult(t0: number): SyncResult {
  return {
    cursor: null,
    itemsUpserted: 0,
    itemsDeleted: 0,
    hasMore: false,
    durationMs: Math.round(performance.now() - t0),
  };
}

export async function runTrivyPass(ctx: SyncContext, deps: TrivyPassDeps): Promise<SyncResult> {
  const t0 = performance.now();
  const inputs = deps.roots();
  const discovery = discoverTrivyRepos(inputs, deps.discovery ?? {});
  const repos = await attachUrns(discovery.repos, deps.remoteUrl);
  const outcome = await deps.runner.exclusive((s) => scanAll(s, repos, deps));
  // `connector remove trivy` aborted this pass (or ran while it waited) and deletes the connector's
  // items: writing now would bring them back. Asked synchronously before the write, so no removal
  // can interleave; first, so an aborted download is not reported as a database failure either.
  if (outcome.aborted()) return trivyAbortedResult(t0);
  if (!outcome.database.databaseReady) {
    throw new Error(outcome.database.reason ?? "Trivy's database is not ready");
  }
  const stopped = deps.runner.isStopping();
  const refusal = orphanRefusal(inputs, discovery, stopped);
  const totals = writeAll(ctx, discovery, outcome.scans, refusal, (deps.now ?? Date.now)());
  const failures = failuresOf(outcome.scans);
  report(ctx, outcome, refusal, failures);
  if (!stopped && failures.length > 0 && failures.length === outcome.scans.length) {
    throw new Error(`trivy: no repository could be scanned: ${failures[0] ?? ""}`);
  }
  const truncated = truncationOf(discovery, outcome.scans);
  return {
    cursor: repoReads(repos, outcome.scans),
    itemsUpserted: totals.upserted,
    itemsDeleted: totals.deleted,
    hasMore: false,
    durationMs: Math.round(performance.now() - t0),
    dropped: { undeclaredType: 0, malformed: skippedOf(outcome.scans), oversized: 0 },
    ...(truncated === undefined ? {} : { truncated }),
  };
}

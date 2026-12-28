import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { connectorFetch } from "./_lib/fetch-outcome.ts";
import { createHotspotPass, type HotspotPass } from "./sonarqube-hotspot-sync.ts";
import { stripTrailingSlashes } from "./sonarqube-issue-mapping.ts";
import { type IssueRun, syncBatchIssues } from "./sonarqube-issue-walk.ts";
import { Truncation } from "./sonarqube-limits.ts";
import { listProjects, projectsForRun, sonarCursor } from "./sonarqube-projects.ts";
import { StrayIds, sweepGoneProjects } from "./sonarqube-sweep.ts";
import { asRecord, stringField } from "./unknown-record.ts";

const SERVICE_ID = "sonarqube";
const DEFAULT_API = "https://sonarcloud.io";
const BATCH_SIZE = 50;

export type SonarqubeSyncableOptions = {
  ensureSonarqubeMcpRunning: () => Promise<void>;
};

function sonarGet(ctx: SyncContext, token: string, base: string, path: string) {
  return connectorFetch(ctx, SERVICE_ID, `${base}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
}

interface SonarCreds {
  readonly token: string;
  readonly base: string;
  readonly organization: string;
}

async function loadSonarCreds(ctx: SyncContext): Promise<SonarCreds | null> {
  const token = (await ctx.getSecret("token"))?.trim() ?? "";
  if (token === "") {
    return null;
  }
  const urlRaw = await ctx.getSecret("url");
  const base = stripTrailingSlashes(urlRaw?.trim() ?? "") || DEFAULT_API;
  const organization = ((await ctx.getSecret("organization")) ?? "").trim();
  return { token, base, organization };
}

interface ProjectSyncOutcome {
  readonly upserted: number;
  readonly deleted: number;
  readonly bytes: number;
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    result.push(arr.slice(i, i + size));
  }
  return result;
}

function extractScmUrl(parsed: unknown): string | null {
  const links = asRecord(parsed)?.["links"];
  if (!Array.isArray(links)) {
    return null;
  }
  for (const l of links) {
    const row = asRecord(l);
    const url = row === undefined ? undefined : stringField(row, "url");
    if (
      row !== undefined &&
      stringField(row, "type") === "scm" &&
      url !== undefined &&
      url !== ""
    ) {
      return url;
    }
  }
  return null;
}

/**
 * One `api/project_links/search` call per project per sync pass. The batch is capped at 50 keys and
 * every call goes through the shared SonarQube rate limiter; results are folded in key order, so the
 * outcome does not depend on completion order. A failed or rejected call leaves the project without a URL.
 */
async function fetchScmUrls(
  ctx: SyncContext,
  creds: SonarCreds,
  projectKeys: readonly string[],
): Promise<{ readonly urls: Map<string, string>; readonly bytes: number }> {
  const outcomes = await Promise.allSettled(
    projectKeys.map((projectKey) =>
      sonarGet(
        ctx,
        creds.token,
        creds.base,
        `/api/project_links/search?${new URLSearchParams({ projectKey }).toString()}`,
      ),
    ),
  );
  const urls = new Map<string, string>();
  let bytes = 0;
  for (const [i, settled] of outcomes.entries()) {
    // A rejected lookup (network error) means no URL for that project and no bytes; it never fails the sync.
    if (settled.status === "rejected") {
      ctx.logger.warn(
        { serviceId: SERVICE_ID, projectKey: projectKeys[i], reason: String(settled.reason) },
        "sonarqube project link lookup rejected",
      );
      continue;
    }
    const outcome = settled.value;
    bytes += outcome.bytes;
    const scm = outcome.kind === "ok" ? extractScmUrl(outcome.parsed) : null;
    const projectKey = projectKeys[i];
    if (scm !== null && projectKey !== undefined) {
      urls.set(projectKey, scm);
    }
  }
  return { urls, bytes };
}

/** What every batch of one run shares. */
interface SonarRun extends IssueRun {
  readonly creds: SonarCreds;
  readonly hotspots: HotspotPass;
}

async function syncProjects(run: SonarRun, projectKeys: string[]): Promise<ProjectSyncOutcome> {
  const scm = await fetchScmUrls(run.ctx, run.creds, projectKeys);
  const issues = await syncBatchIssues(run, projectKeys, scm.urls);
  // After the batch's issues, with the same project links (no second `project_links` call).
  const hot = await run.hotspots.run(projectKeys, scm.urls);
  return {
    upserted: issues.upserted + hot.upserted,
    deleted: issues.deleted + hot.deleted,
    bytes: scm.bytes + issues.bytes + hot.bytes,
  };
}

export function createSonarqubeSyncable(options: SonarqubeSyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureSonarqubeMcpRunning();
      const creds = await loadSonarCreds(ctx);
      if (creds === null) {
        return syncNoopResult(cursor, t0);
      }

      const get = (path: string) => sonarGet(ctx, creds.token, creds.base, path);
      const truncation = new Truncation(ctx.logger);
      const projects = await listProjects(get, creds.organization, truncation);
      const slice = projectsForRun(projects.keys, cursor);

      const now = Date.now();
      let totalUpserted = 0;
      let totalDeleted = 0;
      let totalBytes = projects.bytes;
      const strays = new StrayIds(projects.keys);
      const hotspots = createHotspotPass({
        ctx,
        base: creds.base,
        organization: creds.organization,
        now,
        strays,
        truncation,
        get,
      });

      const run: SonarRun = {
        ctx,
        creds,
        base: creds.base,
        organization: creds.organization,
        now,
        hotspots,
        strays,
        truncation,
        get,
      };

      for (const batch of chunkArray(slice.keys, BATCH_SIZE)) {
        const projectOutcome = await syncProjects(run, batch); // NOSONAR S9382: each batch pages through its issues and upserts as it goes - concurrent batches would interleave those index writes nondeterministically through the shared SonarQube rate limiter
        totalUpserted += projectOutcome.upserted;
        totalDeleted += projectOutcome.deleted;
        totalBytes += projectOutcome.bytes;
      }

      if (projects.listed !== null) totalDeleted += sweepGoneProjects(ctx, projects.listed, strays);
      if (slice.after !== undefined) {
        ctx.logger.info(
          { serviceId: SERVICE_ID, projectsLeft: slice.left },
          "sonarqube: more projects are read in the next run",
        );
      }

      return syncPassCursorSuccess(
        t0,
        totalBytes,
        sonarCursor(slice.after),
        totalUpserted,
        totalDeleted,
        truncation.reason,
      );
    },
  };
}

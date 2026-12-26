import {
  syncPassCursorHttpEmpty,
  syncPassCursorParseEmpty,
  syncPassCursorSuccess,
} from "../sync/pass-cursor-sync-result.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { connectorFetch } from "./_lib/fetch-outcome.ts";
import { upsertMapped } from "./_lib/paginated-sync.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { createHotspotPass, type HotspotPass } from "./sonarqube-hotspot-sync.ts";
import { mapSonarIssueToItem, stripTrailingSlashes } from "./sonarqube-issue-mapping.ts";
import { asRecord, stringField } from "./unknown-record.ts";

const SERVICE_ID = "sonarqube";
const CURSOR_PREFIX = "nimbus-sonarqube1:";
const DEFAULT_API = "https://sonarcloud.io";
const PAGE_SIZE = 100;
const MAX_PAGES_PER_PROJECT = 20;
/**
 * Two queries per batch, each with its own page cap so resolved volume can never push an open issue off
 * the end: every open issue as before, plus the resolved/closed VULNERABILITY issues, whose `resolution`
 * (false-positive, wontfix, fixed) is what the security findings store reads.
 */
const ISSUE_QUERIES: readonly { readonly types: string; readonly statuses: string }[] = [
  { types: "BUG,VULNERABILITY,CODE_SMELL", statuses: "OPEN,CONFIRMED,REOPENED" },
  { types: "VULNERABILITY", statuses: "RESOLVED,CLOSED" },
];

type SonarCursorV1 = { pass: number };

function encodeCursor(c: SonarCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

function pass1Cursor(): string {
  return encodeCursor({ pass: 1 });
}

export type SonarqubeSyncableOptions = {
  ensureSonarqubeMcpRunning: () => Promise<void>;
};

function sonarGet(ctx: SyncContext, token: string, base: string, path: string) {
  return connectorFetch(ctx, SERVICE_ID, `${base}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
}

function extractProjectKeys(parsed: unknown): string[] {
  const root = asRecord(parsed) ?? {};
  const components = root["components"];
  if (!Array.isArray(components)) {
    return [];
  }
  const out: string[] = [];
  for (const c of components) {
    const row = asRecord(c);
    if (row === undefined) {
      continue;
    }
    const key = stringField(row, "key");
    if (key !== undefined && key !== "") {
      out.push(key);
    }
  }
  return out;
}

function extractIssues(parsed: unknown): unknown[] {
  const root = asRecord(parsed) ?? {};
  const issues = root["issues"];
  return Array.isArray(issues) ? issues : [];
}

function extractTotal(parsed: unknown): number {
  const root = asRecord(parsed) ?? {};
  const paging = asRecord(root["paging"]) ?? {};
  const total = paging["total"];
  return typeof total === "number" && Number.isFinite(total) ? Math.trunc(total) : 0;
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

async function syncProjects(
  ctx: SyncContext,
  creds: SonarCreds,
  projectKeys: string[],
  now: number,
  hotspots: HotspotPass,
): Promise<ProjectSyncOutcome> {
  const scm = await fetchScmUrls(ctx, creds, projectKeys);
  // The queries are independent: one's pages never depend on another's.
  const done = await Promise.all(
    ISSUE_QUERIES.map((query) => syncIssueQuery(ctx, creds, projectKeys, query, now, scm.urls)),
  );
  // After the batch's issues, with the same project links (no second `project_links` call).
  const hot = await hotspots.run(projectKeys, scm.urls);
  return {
    upserted: done.reduce((n, d) => n + d.upserted, hot.upserted),
    bytes: done.reduce((n, d) => n + d.bytes, scm.bytes + hot.bytes),
  };
}

async function syncIssueQuery(
  ctx: SyncContext,
  creds: SonarCreds,
  projectKeys: string[],
  query: { readonly types: string; readonly statuses: string },
  now: number,
  scmUrls: ReadonlyMap<string, string>,
): Promise<ProjectSyncOutcome> {
  let upserted = 0;
  let bytes = 0;
  for (let page = 1; page <= MAX_PAGES_PER_PROJECT; page += 1) {
    const issuesParams = new URLSearchParams({
      componentKeys: projectKeys.join(","),
      types: query.types,
      statuses: query.statuses,
      ps: String(PAGE_SIZE),
      p: String(page),
    });
    const outcome = await sonarGet(
      ctx,
      creds.token,
      creds.base,
      `/api/issues/search?${issuesParams.toString()}`,
    );
    bytes += outcome.bytes;
    if (outcome.kind !== "ok") {
      break;
    }
    const issues = extractIssues(outcome.parsed);
    upserted += upsertSonarIssues(ctx, creds, issues, now, scmUrls);
    const total = extractTotal(outcome.parsed);
    if (issues.length < PAGE_SIZE || page * PAGE_SIZE >= total) {
      break;
    }
  }
  return { upserted, bytes };
}

function upsertSonarIssues(
  ctx: SyncContext,
  creds: SonarCreds,
  issues: readonly unknown[],
  now: number,
  scmUrlByProjectKey: ReadonlyMap<string, string>,
): number {
  return upsertMapped(ctx, issues, (issue) =>
    mapSonarIssueToItem(issue, {
      baseUrl: creds.base,
      organization: creds.organization,
      syncedAt: now,
      scmUrlByProjectKey,
    }),
  );
}

function buildComponentsPath(organization: string): string {
  const params = new URLSearchParams({ qualifiers: "TRK", ps: String(PAGE_SIZE) });
  if (organization !== "") {
    params.set("organization", organization);
  }
  return `/api/components/search?${params.toString()}`;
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

      const projectsOutcome = await sonarGet(
        ctx,
        creds.token,
        creds.base,
        buildComponentsPath(creds.organization),
      );
      if (projectsOutcome.kind === "http_error") {
        return syncPassCursorHttpEmpty(t0, projectsOutcome.bytes, cursor, pass1Cursor());
      }
      if (projectsOutcome.kind === "parse_error") {
        return syncPassCursorParseEmpty(t0, projectsOutcome.bytes, pass1Cursor());
      }

      const now = Date.now();
      let totalUpserted = 0;
      let totalBytes = projectsOutcome.bytes;
      const allProjectKeys = extractProjectKeys(projectsOutcome.parsed);
      const batches = chunkArray(allProjectKeys, 50);
      const hotspots = createHotspotPass({
        ctx,
        base: creds.base,
        organization: creds.organization,
        now,
        get: (path) => sonarGet(ctx, creds.token, creds.base, path),
      });

      for (const batch of batches) {
        const projectOutcome = await syncProjects(ctx, creds, batch, now, hotspots); // NOSONAR S9382: each batch pages through its issues and upserts as it goes - concurrent batches would interleave those index writes nondeterministically through the shared SonarQube rate limiter
        totalUpserted += projectOutcome.upserted;
        totalBytes += projectOutcome.bytes;
      }

      return syncPassCursorSuccess(t0, totalBytes, pass1Cursor(), totalUpserted);
    },
  };
}

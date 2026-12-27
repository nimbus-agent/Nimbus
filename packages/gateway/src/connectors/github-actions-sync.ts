import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { failWhenEveryPartFailed, httpFailed, unreadableAnswer } from "../sync/request-failed.ts";
import {
  type Syncable,
  type SyncContext,
  type SyncRequestFailedError,
  type SyncResult,
  syncNoopResult,
} from "../sync/types.ts";
import { buildCiRunMetadata, normalizeGithubActionsConclusion } from "./ci-run-meta.ts";
import { storedRunIsUnfinished } from "./ci-run-refresh.ts";
import { readGithubCredentialPair } from "./github-api-base.ts";
import { decodeNimbusJsonCursorObject, encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";
import { asRecord, numberField, stringField } from "./unknown-record.ts";

const SERVICE_ID = "github_actions";
const CURSOR_PREFIX = "nimbus-gha1:";

type GhaSyncCursorV1 = { repos: Record<string, number> };

function encodeCursor(c: GhaSyncCursorV1): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, c);
}

function decodeCursor(raw: string | null): GhaSyncCursorV1 | null {
  const rec = decodeNimbusJsonCursorObject(raw, CURSOR_PREFIX);
  if (rec === null) {
    return null;
  }
  const reposRaw = rec["repos"];
  if (reposRaw === null || typeof reposRaw !== "object" || Array.isArray(reposRaw)) {
    return { repos: {} };
  }
  const repos: Record<string, number> = {};
  for (const [k, v] of Object.entries(reposRaw as Record<string, unknown>)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      repos[k] = Math.floor(v);
    }
  }
  return { repos };
}

function applyGithubRateLimitPenaltyIfNeeded(ctx: SyncContext, res: Response): void {
  if (res.status === 403) {
    const remaining = res.headers.get("x-ratelimit-remaining");
    if (remaining === "0" || remaining === null) {
      const retryAfter = res.headers.get("retry-after");
      const sec = retryAfter === null ? 60 : Number.parseInt(retryAfter, 10);
      const ms = Number.isFinite(sec) && sec > 0 ? sec * 1000 : 60_000;
      ctx.rateLimiter.penalise("github", ms);
    }
  }
}

function splitOwnerRepo(full: string): { owner: string; repo: string } | null {
  const i = full.indexOf("/");
  if (i <= 0 || i >= full.length - 1) {
    return null;
  }
  return { owner: full.slice(0, i), repo: full.slice(i + 1) };
}

function buildGithubActionsRunTitle(
  display: string | undefined,
  name: string | undefined,
  id: number,
  conclusion: string | undefined,
  status: string | undefined,
): string {
  const titleBase = display ?? name ?? `Run ${String(id)}`;
  if (conclusion !== undefined && conclusion !== "") {
    return `${titleBase} — ${conclusion}`;
  }
  if (status !== undefined && status !== "") {
    return `${titleBase} (${status})`;
  }
  return titleBase;
}

function parseGithubWorkflowRunsArray(text: string): unknown[] | null {
  let parsedRoot: unknown;
  try {
    parsedRoot = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  const root = asRecord(parsedRoot);
  if (root === undefined) {
    return null;
  }
  const wr = root["workflow_runs"];
  return Array.isArray(wr) ? wr : null;
}

/**
 * The full `ci_run` metadata for one GitHub Actions `workflow_run`. Raw keys keep their historical
 * camelCase names for display; readers read only the canonical keys `buildCiRunMetadata` adds.
 * `repo` is new: before the contract the repo full name lived only in `externalId`, which is why
 * DORA's deploy lane could never match a GitHub Actions run.
 */
export function githubActionsRunMetadata(
  repoFull: string,
  run: Record<string, unknown>,
  now: number,
): Record<string, unknown> {
  const conclusion = stringField(run, "conclusion");
  const status = stringField(run, "status");
  const name = stringField(run, "name");
  const headBranch = stringField(run, "head_branch");
  const headSha = stringField(run, "head_sha");
  const runStarted = stringField(run, "run_started_at");
  const updatedAt = stringField(run, "updated_at");
  const tEnd = updatedAt === undefined ? now : Date.parse(updatedAt);
  const tStart = runStarted === undefined ? tEnd : Date.parse(runStarted);
  const durationMs =
    Number.isFinite(tEnd) && Number.isFinite(tStart) && tEnd >= tStart ? tEnd - tStart : null;
  const raw: Record<string, unknown> = {
    workflowName: name ?? null,
    runId: numberField(run, "id") ?? null,
    event: stringField(run, "event") ?? null,
    headSha: headSha ?? null,
    headBranch: headBranch ?? null,
    durationMs,
    status: status ?? null,
  };
  return buildCiRunMetadata(raw, {
    conclusion: normalizeGithubActionsConclusion(status, conclusion),
    conclusionRaw: conclusion ?? status,
    branch: headBranch,
    repo: repoFull,
    workflowName: name,
    headSha,
  });
}

function tryUpsertGithubActionsRun(
  ctx: SyncContext,
  full: string,
  item: unknown,
  lastSeen: number,
  floorMs: number,
  now: number,
): { upserted: 0 | 1; runId: number | null } {
  const run = asRecord(item);
  if (run === undefined) {
    return { upserted: 0, runId: null };
  }
  const id = numberField(run, "id");
  if (id === undefined) {
    return { upserted: 0, runId: null };
  }
  const externalId = `${full}#run-${String(id)}`;
  if (id <= lastSeen && !storedRunIsUnfinished(ctx.itemMetadata, SERVICE_ID, externalId)) {
    return { upserted: 0, runId: null };
  }
  const createdRaw = stringField(run, "created_at");
  const createdMs = createdRaw === undefined ? Number.NaN : Date.parse(createdRaw);
  if (Number.isFinite(createdMs) && createdMs < floorMs) {
    return { upserted: 0, runId: null };
  }
  const htmlUrl = stringField(run, "html_url");
  const name = stringField(run, "name");
  const display = stringField(run, "display_title");
  const conclusion = stringField(run, "conclusion");
  const status = stringField(run, "status");
  const title = buildGithubActionsRunTitle(display, name, id, conclusion, status);
  const modifiedAt = Number.isFinite(createdMs) ? createdMs : now;
  ctx.upsertItem({
    service: SERVICE_ID,
    type: "ci_run",
    externalId,
    title: title.length > 512 ? title.slice(0, 512) : title,
    bodyPreview: "",
    url: htmlUrl ?? null,
    canonicalUrl: htmlUrl ?? null,
    modifiedAt,
    authorId: null,
    metadata: githubActionsRunMetadata(full, run, now),
    pinned: false,
    syncedAt: now,
  });
  return { upserted: 1, runId: id };
}

type GithubActionsRepoSyncArgs = {
  ctx: SyncContext;
  full: string;
  owner: string;
  repo: string;
  headers: Record<string, string>;
  /** The resolved REST root (github.com or the configured GHES `/api/v3`). */
  restRoot: string;
  lastSeen: number;
  floorMs: number;
  now: number;
};

/** One repository's runs; `failure` is why none were read. */
interface RepoRuns {
  readonly upserted: number;
  readonly bytes: number;
  readonly maxId: number;
  readonly failure: SyncRequestFailedError | null;
}

async function syncGithubActionsForRepo(args: GithubActionsRepoSyncArgs): Promise<RepoRuns> {
  const { ctx, full, owner, repo, headers, restRoot, lastSeen, floorMs, now } = args;
  await ctx.rateLimiter.acquire("github");
  const u = new URL(
    `${restRoot}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs`,
  );
  u.searchParams.set("per_page", "30");
  const res = await fetchSameOriginOnly(u.toString(), { headers });
  const text = await res.text();
  const bytes = text.length;
  applyGithubRateLimitPenaltyIfNeeded(ctx, res);
  if (!res.ok) {
    ctx.logger.warn(
      { serviceId: SERVICE_ID, repo: full, status: res.status },
      "github_actions sync: failed to list runs",
    );
    const failure = httpFailed("github_actions runs", res.status);
    return { upserted: 0, bytes, maxId: lastSeen, failure };
  }
  const wr = parseGithubWorkflowRunsArray(text);
  if (wr === null) {
    const failure = unreadableAnswer("github_actions runs", text);
    return { upserted: 0, bytes, maxId: lastSeen, failure };
  }
  let maxId = lastSeen;
  let upserted = 0;
  for (const item of wr) {
    const r = tryUpsertGithubActionsRun(ctx, full, item, lastSeen, floorMs, now);
    upserted += r.upserted;
    if (r.runId !== null && r.runId > maxId) {
      maxId = r.runId;
    }
  }
  return { upserted, bytes, maxId, failure: null };
}

export type GithubActionsSyncableOptions = {
  ensureGithubMcpRunning: () => Promise<void>;
};

export function createGithubActionsSyncable(options: GithubActionsSyncableOptions): Syncable {
  const initialSyncDepthDays = 14;
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 60 * 1000,
    initialSyncDepthDays,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureGithubMcpRunning();

      // The base is a shared secret, read exactly like the PAT, as ONE consistent pair. Absent =
      // github.com; present but invalid, or changed mid-read, FAILS CLOSED (no request, never
      // api.github.com).
      const pair = await readGithubCredentialPair((k) => ctx.getSharedSecret("github", k));
      if (pair.kind !== "ok") {
        ctx.logger.warn(
          { serviceId: SERVICE_ID },
          "github_actions sync: the stored github api_base is not valid or changed mid-read; making no request",
        );
        return syncNoopResult(cursor, t0);
      }
      const pat = pair.pat;
      if (pat === null || pat.trim() === "") {
        return syncNoopResult(cursor, t0);
      }
      const base = pair.base;

      // Only repositories indexed from THIS instance (their `url` is on its web origin).
      const repos = ctx.listIndexedMetadataValuesForOrigin("github", "repo", base.webOrigin);
      if (repos.length === 0) {
        return syncNoopResult(cursor, t0);
      }

      const prev = decodeCursor(cursor) ?? { repos: {} };
      const nextRepos: Record<string, number> = { ...prev.repos };
      let upserted = 0;
      let bytes = 0;
      const now = Date.now();
      const floorMs = now - initialSyncDepthDays * 86_400_000;

      const headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        Authorization: `Bearer ${pat.trim()}`,
      };

      let attempted = 0;
      const failures: SyncRequestFailedError[] = [];

      for (const full of repos) {
        const parts = splitOwnerRepo(full);
        if (parts === null) {
          continue;
        }
        const lastSeen = nextRepos[full] ?? 0;
        const repoArgs: GithubActionsRepoSyncArgs = {
          ctx,
          full,
          owner: parts.owner,
          repo: parts.repo,
          headers,
          restRoot: base.restRoot,
          lastSeen,
          floorMs,
          now,
        };
        const r = await syncGithubActionsForRepo(repoArgs); // NOSONAR S9382: one repo at a time through the shared GitHub rate limiter - the list is every indexed repo (uncapped), and a rate-limit 403's penalty from one response must throttle the next request
        bytes += r.bytes;
        upserted += r.upserted;
        nextRepos[full] = r.maxId;
        attempted += 1;
        if (r.failure !== null) failures.push(r.failure);
      }

      failWhenEveryPartFailed(attempted, failures);

      return syncPassCursorSuccess(t0, bytes, encodeCursor({ repos: nextRepos }), upserted);
    },
  };
}

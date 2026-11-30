import {
  syncPassCursorHttpEmpty,
  syncPassCursorParseEmpty,
  syncPassCursorSuccess,
} from "../sync/pass-cursor-sync-result.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { connectorFetch } from "./_lib/fetch-outcome.ts";
import { upsertMapped } from "./_lib/paginated-sync.ts";
import { type FlagChange, optionalRead, recordFlagChange } from "./flag-change.ts";
import { mapFlagsmithFeatureToItem } from "./flagsmith-feature-mapping.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { asRecord, numberField, stringField } from "./unknown-record.ts";

const SERVICE_ID = "flagsmith";
const CURSOR_PREFIX = "nimbus-flagsmith1:";
const DEFAULT_API_BASE = "https://api.flagsmith.com";
const PAGE_SIZE = 100;
const MAX_PAGES_PER_PROJECT = 20;
/**
 * Environments per project, and feature-state pages per environment (Flagsmith serves 10 states a
 * page), read for change times: at most 200 extra requests a project under Flagsmith's 60-a-minute
 * limit. A feature past either cap has no recorded change time.
 */
export const FLAGSMITH_MAX_ENVIRONMENTS = 10;
export const FLAGSMITH_MAX_STATE_PAGES_PER_ENVIRONMENT = 20;

type FlagsmithCursorV1 = { pass: number };

function pass1Cursor(): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { pass: 1 } satisfies FlagsmithCursorV1);
}

export type FlagsmithSyncableOptions = {
  ensureFlagsmithMcpRunning: () => Promise<void>;
};

interface FlagsmithCreds {
  readonly token: string;
  readonly apiBase: string;
}

async function loadCreds(ctx: SyncContext): Promise<FlagsmithCreds | null> {
  const token = (await ctx.getSecret("token"))?.trim() ?? "";
  if (token === "") {
    return null;
  }
  const baseRaw = (await ctx.getSecret("api_base"))?.trim() ?? "";
  return {
    token,
    apiBase: baseRaw === "" ? DEFAULT_API_BASE : baseRaw,
  };
}

/** `logPath`, when given, is what a failure log names instead of `path` (it carries no key). */
function fsGet(ctx: SyncContext, creds: FlagsmithCreds, path: string, logPath: string = path) {
  return connectorFetch(
    ctx,
    SERVICE_ID,
    `${creds.apiBase}/api/v1${path}`,
    { headers: { Authorization: `Token ${creds.token}`, Accept: "application/json" } },
    undefined,
    `${creds.apiBase}/api/v1${logPath}`,
  );
}

function extractArray(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  const root = asRecord(parsed) ?? {};
  const results = root["results"];
  if (Array.isArray(results)) {
    return results;
  }
  const items = root["items"];
  return Array.isArray(items) ? items : [];
}

interface FlagsmithProject {
  readonly id: number;
  readonly name: string;
}

function extractProjects(parsed: unknown): FlagsmithProject[] {
  const out: FlagsmithProject[] = [];
  for (const p of extractArray(parsed)) {
    const row = asRecord(p);
    if (row === undefined) {
      continue;
    }
    const id = numberField(row, "id");
    if (id === undefined) {
      continue;
    }
    out.push({ id, name: stringField(row, "name") ?? "" });
  }
  return out;
}

function extractTagMap(parsed: unknown): Record<number, string> {
  const map: Record<number, string> = {};
  for (const t of extractArray(parsed)) {
    const row = asRecord(t);
    if (row === undefined) {
      continue;
    }
    const id = numberField(row, "id");
    const label = stringField(row, "label");
    if (id !== undefined && label !== undefined && label !== "") {
      map[id] = label;
    }
  }
  return map;
}

function featuresPath(projectId: number, page: number): string {
  const params = new URLSearchParams({
    page_size: String(PAGE_SIZE),
    page: String(page),
  });
  return `/projects/${encodeURIComponent(String(projectId))}/features/?${params.toString()}`;
}

function tagsPath(projectId: number): string {
  return `/projects/${encodeURIComponent(String(projectId))}/tags/`;
}

function extractFeaturesPage(parsed: unknown): { features: unknown[]; hasNext: boolean } {
  const root = asRecord(parsed) ?? {};
  const results = root["results"];
  const features = Array.isArray(results) ? results : [];
  const hasNext = root["next"] !== null && root["next"] !== undefined;
  return { features, hasNext };
}

interface FlagsmithEnvironment {
  readonly apiKey: string;
  readonly name: string;
}

/** A page-number list's next page exists while `next` is set (a bare array is one page). */
function hasNextPage(parsed: unknown): boolean {
  const next = asRecord(parsed)?.["next"];
  return next !== null && next !== undefined;
}

async function listEnvironments(
  ctx: SyncContext,
  creds: FlagsmithCreds,
  projectId: number,
): Promise<{ envs: FlagsmithEnvironment[]; bytes: number }> {
  const envs: FlagsmithEnvironment[] = [];
  let bytes = 0;
  for (
    let page = 1;
    envs.length < FLAGSMITH_MAX_ENVIRONMENTS && page <= FLAGSMITH_MAX_STATE_PAGES_PER_ENVIRONMENT;
    page += 1
  ) {
    const params = new URLSearchParams({ project: String(projectId), page: String(page) });
    const read = () => fsGet(ctx, creds, `/environments/?${params.toString()}`);
    const outcome = await optionalRead(read); // NOSONAR S9382: page by page through the shared Flagsmith rate limiter, until FLAGSMITH_MAX_ENVIRONMENTS
    bytes += outcome.bytes;
    if (outcome.kind !== "ok") break;
    for (const e of extractArray(outcome.parsed)) {
      const row = asRecord(e);
      const apiKey = row === undefined ? undefined : stringField(row, "api_key");
      if (row === undefined || apiKey === undefined || apiKey === "") continue;
      const name = stringField(row, "name");
      // An unnamed environment is skipped: its only other label is its key, which is never stored.
      if (name === undefined || name === "") continue;
      envs.push({ apiKey, name });
      if (envs.length === FLAGSMITH_MAX_ENVIRONMENTS) break;
    }
    if (!hasNextPage(outcome.parsed)) break;
  }
  return { envs, bytes };
}

/**
 * Per feature id, the latest `updated_at` of its environment-default feature state across the
 * project's environments (`/environments/{api_key}/featurestates/`, which serves the live states
 * with feature versioning on or off). Identity and segment overrides are not counted; a failing
 * call leaves the affected features without a time. The environment key is never logged (the
 * failure log names `<key>`) and never stored (an unnamed environment is skipped).
 */
async function readChanges(
  ctx: SyncContext,
  creds: FlagsmithCreds,
  projectId: number,
): Promise<{ changes: Map<number, FlagChange>; bytes: number }> {
  const changes = new Map<number, FlagChange>();
  const listed = await listEnvironments(ctx, creds, projectId);
  let bytes = listed.bytes;
  for (const env of listed.envs) {
    const base = `/environments/${encodeURIComponent(env.apiKey)}/featurestates/`;
    for (let page = 1; page <= FLAGSMITH_MAX_STATE_PAGES_PER_ENVIRONMENT; page += 1) {
      const query = `?page=${String(page)}`;
      const logged = `/environments/<key>/featurestates/${query}`;
      const outcome = await optionalRead(() => fsGet(ctx, creds, `${base}${query}`, logged)); // NOSONAR S9382: one environment and page at a time through the shared Flagsmith rate limiter; both capped
      bytes += outcome.bytes;
      if (outcome.kind !== "ok") break;
      for (const s of extractArray(outcome.parsed)) {
        const row = asRecord(s);
        if (row === undefined) continue;
        const feature = row["feature"];
        const override =
          (row["identity"] ?? null) !== null || (row["feature_segment"] ?? null) !== null;
        if (typeof feature !== "number" || override) continue;
        const at = row["updated_at"];
        recordFlagChange(
          changes,
          feature,
          env.name,
          typeof at === "string" ? Date.parse(at) : null,
        );
      }
      if (!hasNextPage(outcome.parsed)) break;
    }
  }
  return { changes, bytes };
}

function upsertFeatures(
  ctx: SyncContext,
  creds: FlagsmithCreds,
  project: FlagsmithProject,
  tagMap: Record<number, string>,
  features: readonly unknown[],
  now: number,
  changes: ReadonlyMap<number, FlagChange>,
): number {
  return upsertMapped(ctx, features, (f) =>
    mapFlagsmithFeatureToItem(f, {
      apiBase: creds.apiBase,
      projectId: project.id,
      projectName: project.name,
      tagMap,
      syncedAt: now,
      changes,
    }),
  );
}

type ProjectsOutcome =
  | { readonly projects: FlagsmithProject[]; readonly bytes: number }
  | { readonly error: "http_error" | "parse_error"; readonly bytes: number };

async function resolveProjects(ctx: SyncContext, creds: FlagsmithCreds): Promise<ProjectsOutcome> {
  const outcome = await fsGet(ctx, creds, "/projects/");
  if (outcome.kind === "ok") {
    return { projects: extractProjects(outcome.parsed), bytes: outcome.bytes };
  }
  return { error: outcome.kind, bytes: outcome.bytes };
}

async function syncProjectFeatures(
  ctx: SyncContext,
  creds: FlagsmithCreds,
  project: FlagsmithProject,
  now: number,
): Promise<{ upserted: number; bytes: number }> {
  let upserted = 0;
  let bytes = 0;

  const tagsOutcome = await fsGet(ctx, creds, tagsPath(project.id));
  bytes += tagsOutcome.bytes;
  const tagMap = tagsOutcome.kind === "ok" ? extractTagMap(tagsOutcome.parsed) : {};
  const read = await readChanges(ctx, creds, project.id);
  bytes += read.bytes;

  for (let page = 1; page <= MAX_PAGES_PER_PROJECT; page += 1) {
    const outcome = await fsGet(ctx, creds, featuresPath(project.id, page));
    bytes += outcome.bytes;
    if (outcome.kind !== "ok") {
      break;
    }
    const { features, hasNext } = extractFeaturesPage(outcome.parsed);
    upserted += upsertFeatures(ctx, creds, project, tagMap, features, now, read.changes);
    if (!hasNext || features.length < PAGE_SIZE) {
      break;
    }
  }
  return { upserted, bytes };
}

export function createFlagsmithSyncable(options: FlagsmithSyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureFlagsmithMcpRunning();
      const creds = await loadCreds(ctx);
      if (creds === null) {
        return syncNoopResult(cursor, t0);
      }

      const resolved = await resolveProjects(ctx, creds);
      let totalBytes = resolved.bytes;
      if ("error" in resolved) {
        return resolved.error === "http_error"
          ? syncPassCursorHttpEmpty(t0, totalBytes, cursor, pass1Cursor())
          : syncPassCursorParseEmpty(t0, totalBytes, pass1Cursor());
      }

      const now = Date.now();
      let totalUpserted = 0;
      for (const project of resolved.projects) {
        const result = await syncProjectFeatures(ctx, creds, project, now); // NOSONAR S9382: one project at a time through the shared Flagsmith rate limiter - each project paginates its features (page by page, until a short page) and the project list is uncapped
        totalUpserted += result.upserted;
        totalBytes += result.bytes;
      }

      return syncPassCursorSuccess(t0, totalBytes, pass1Cursor(), totalUpserted);
    },
  };
}

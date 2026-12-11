import {
  syncPassCursorHttpEmpty,
  syncPassCursorParseEmpty,
  syncPassCursorSuccess,
} from "../sync/pass-cursor-sync-result.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { connectorFetch } from "./_lib/fetch-outcome.ts";
import { upsertMapped } from "./_lib/paginated-sync.ts";
import { type FlagChange, optionalRead, recordFlagChange } from "./flag-change.ts";
import { runFlagsmithCatalogPass } from "./flagsmith-catalog.ts";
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
/** Pages of one project's environment list (the stated ten-page bound per list). */
export const FLAGSMITH_MAX_ENVIRONMENT_LIST_PAGES = 10;

type FlagsmithCursorV1 = { pass: number };

function pass1Cursor(): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { pass: 1 } satisfies FlagsmithCursorV1);
}

export type FlagsmithSyncableOptions = {
  ensureFlagsmithMcpRunning: () => Promise<void>;
  /** Phase 8 S2b: also index environments and segments (production registration sets it). */
  catalog?: boolean;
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
    {
      headers: { Authorization: `Token ${creds.token}`, Accept: "application/json" },
      // Bounded: a host that never answers cannot hold the flag sync (Phase 8 S2b review).
      signal: AbortSignal.timeout(30_000),
    },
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
  readonly id: number | null;
  readonly description: string | null;
}

/** A list page's rows: a bare array (Flagsmith v1) or `{ results: [...] }`; anything else is null. */
function pageRows(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  const results = asRecord(parsed)?.["results"];
  return Array.isArray(results) ? results : null;
}

/** A page-number list's next page exists while `next` is set (a bare array is one page). */
function hasNextPage(parsed: unknown): boolean {
  const next = asRecord(parsed)?.["next"];
  return next !== null && next !== undefined;
}

/**
 * The project's environments (at most FLAGSMITH_MAX_ENVIRONMENTS). `complete` is true only when every
 * page read and validated, the list ended within the cap, and no environment was skipped (an unnamed
 * or keyless one) — the condition for pruning environments and for writing `env_states`.
 */
/** Pushes the page's valid environments (within the cap) onto `envs`; returns how many rows it held. */
function collectEnvironments(rows: readonly unknown[], envs: FlagsmithEnvironment[]): number {
  for (const e of rows) {
    const env = environmentOf(e);
    if (env !== null && envs.length < FLAGSMITH_MAX_ENVIRONMENTS) envs.push(env);
  }
  return rows.length;
}

async function listEnvironments(
  ctx: SyncContext,
  creds: FlagsmithCreds,
  projectId: number,
): Promise<{ envs: FlagsmithEnvironment[]; complete: boolean; bytes: number }> {
  const envs: FlagsmithEnvironment[] = [];
  let bytes = 0;
  let seen = 0;
  for (let page = 1; page <= FLAGSMITH_MAX_ENVIRONMENT_LIST_PAGES; page += 1) {
    const params = new URLSearchParams({ project: String(projectId), page: String(page) });
    const read = () => fsGet(ctx, creds, `/environments/?${params.toString()}`);
    const outcome = await optionalRead(read); // NOSONAR S9382: page by page through the shared Flagsmith rate limiter, until FLAGSMITH_MAX_ENVIRONMENTS
    bytes += outcome.bytes;
    const rows = outcome.kind === "ok" ? pageRows(outcome.parsed) : null;
    if (rows === null) return { envs, complete: false, bytes };
    seen += collectEnvironments(rows, envs);
    if (outcome.kind === "ok" && !hasNextPage(outcome.parsed)) {
      return { envs, complete: seen === envs.length, bytes };
    }
    // Past the cap the list can never be complete: stop reading pages.
    if (seen > FLAGSMITH_MAX_ENVIRONMENTS) return { envs, complete: false, bytes };
  }
  return { envs, complete: false, bytes };
}

function environmentOf(e: unknown): FlagsmithEnvironment | null {
  const row = asRecord(e);
  const apiKey = row === undefined ? undefined : stringField(row, "api_key");
  if (row === undefined || apiKey === undefined || apiKey === "") return null;
  const name = stringField(row, "name");
  // An unnamed environment is skipped: its only other label is its key, which is never stored.
  if (name === undefined || name === "") return null;
  return {
    apiKey,
    name,
    id: numberField(row, "id") ?? null,
    description: stringField(row, "description") ?? null,
  };
}

type StateSink = {
  readonly changes: Map<number, FlagChange>;
  readonly enabled: Map<number, Record<string, boolean>>;
};

/** One environment-default feature state: its flag's change time and enabled bit (overrides skipped). */
function absorbFeatureState(s: unknown, envName: string, sink: StateSink): void {
  const row = asRecord(s);
  if (row === undefined) return;
  const feature = row["feature"];
  const override = (row["identity"] ?? null) !== null || (row["feature_segment"] ?? null) !== null;
  if (typeof feature !== "number" || override) return;
  if (typeof row["enabled"] === "boolean") {
    sink.enabled.set(feature, { ...sink.enabled.get(feature), [envName]: row["enabled"] });
  }
  const at = row["updated_at"];
  recordFlagChange(sink.changes, feature, envName, typeof at === "string" ? Date.parse(at) : null);
}

/** Reads one environment's feature-state pages into `sink`; `complete` only when the last page was reached. */
async function readEnvironmentStates(
  ctx: SyncContext,
  creds: FlagsmithCreds,
  env: FlagsmithEnvironment,
  sink: StateSink,
): Promise<{ complete: boolean; bytes: number }> {
  let bytes = 0;
  const base = `/environments/${encodeURIComponent(env.apiKey)}/featurestates/`;
  for (let page = 1; page <= FLAGSMITH_MAX_STATE_PAGES_PER_ENVIRONMENT; page += 1) {
    const query = `?page=${String(page)}`;
    const logged = `/environments/<key>/featurestates/${query}`;
    const outcome = await optionalRead(() => fsGet(ctx, creds, `${base}${query}`, logged)); // NOSONAR S9382: one environment and page at a time through the shared Flagsmith rate limiter; both capped
    bytes += outcome.bytes;
    const rows = outcome.kind === "ok" ? pageRows(outcome.parsed) : null;
    if (rows === null) break;
    for (const s of rows) absorbFeatureState(s, env.name, sink);
    if (outcome.kind === "ok" && !hasNextPage(outcome.parsed)) return { complete: true, bytes };
  }
  return { complete: false, bytes };
}

/** A flag's `env_states` only when every environment was read in full and gave it a boolean. */
function completeEnvStates(
  envs: readonly FlagsmithEnvironment[],
  enabled: ReadonlyMap<number, Record<string, boolean>>,
  statesComplete: boolean,
): Map<number, Record<string, boolean>> {
  const envStates = new Map<number, Record<string, boolean>>();
  // States are keyed by environment name; two environments with one name would collapse into one.
  const names = new Set(envs.map((e) => e.name));
  if (!statesComplete || names.size !== envs.length) return envStates;
  for (const [feature, states] of enabled) {
    if (envs.every((e) => typeof states[e.name] === "boolean")) envStates.set(feature, states);
  }
  return envStates;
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
): Promise<ProjectChanges> {
  const sink: StateSink = { changes: new Map(), enabled: new Map() };
  const listed = await listEnvironments(ctx, creds, projectId);
  let bytes = listed.bytes;
  let statesComplete = listed.complete && listed.envs.length > 0;
  for (const env of listed.envs) {
    const read = await readEnvironmentStates(ctx, creds, env, sink); // NOSONAR S9382: one environment at a time through the shared Flagsmith rate limiter; capped
    bytes += read.bytes;
    statesComplete &&= read.complete;
  }
  const envStates = completeEnvStates(listed.envs, sink.enabled, statesComplete);
  return {
    changes: sink.changes,
    envStates,
    envs: listed.envs,
    envsComplete: listed.complete,
    bytes,
  };
}

type ProjectChanges = {
  changes: Map<number, FlagChange>;
  envStates: Map<number, Record<string, boolean>>;
  envs: FlagsmithEnvironment[];
  envsComplete: boolean;
  bytes: number;
};

function upsertFeatures(
  ctx: SyncContext,
  creds: FlagsmithCreds,
  project: FlagsmithProject,
  tagMap: Record<number, string>,
  features: readonly unknown[],
  now: number,
  read: ProjectChanges,
): number {
  return upsertMapped(ctx, features, (f) =>
    mapFlagsmithFeatureToItem(f, {
      apiBase: creds.apiBase,
      projectId: project.id,
      projectName: project.name,
      tagMap,
      syncedAt: now,
      changes: read.changes,
      envStates: read.envStates,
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
  catalog: boolean,
): Promise<{ upserted: number; deleted: number; bytes: number }> {
  let upserted = 0;
  let deleted = 0;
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
    upserted += upsertFeatures(ctx, creds, project, tagMap, features, now, read);
    if (!hasNext || features.length < PAGE_SIZE) {
      break;
    }
  }
  if (catalog) {
    const c = await runFlagsmithCatalogPass(ctx, {
      get: (path) => fsGet(ctx, creds, path),
      project,
      environments: read.envs.flatMap((e) =>
        e.id === null ? [] : [{ id: e.id, name: e.name, description: e.description }],
      ),
      environmentsComplete: read.envsComplete && read.envs.every((e) => e.id !== null),
    });
    upserted += c.upserted;
    deleted += c.deleted;
    bytes += c.bytes;
  }
  return { upserted, deleted, bytes };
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
      let totalDeleted = 0;
      const catalog = options.catalog === true;
      for (const project of resolved.projects) {
        const result = await syncProjectFeatures(ctx, creds, project, now, catalog); // NOSONAR S9382: one project at a time through the shared Flagsmith rate limiter - each project paginates its features (page by page, until a short page) and the project list is uncapped
        totalUpserted += result.upserted;
        totalDeleted += result.deleted;
        totalBytes += result.bytes;
      }

      return {
        ...syncPassCursorSuccess(t0, totalBytes, pass1Cursor(), totalUpserted),
        itemsDeleted: totalDeleted,
      };
    },
  };
}

import { syncPassCursorSuccess } from "../sync/pass-cursor-sync-result.ts";
import { type FailedRequest, requestFailed, unexpectedAnswer } from "../sync/request-failed.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { connectorFetch } from "./_lib/fetch-outcome.ts";
import { upsertMapped } from "./_lib/paginated-sync.ts";
import { mapLaunchDarklyFlagToItem } from "./launchdarkly-flag-mapping.ts";
import { type LdProjectEnvironments, runLaunchdarklySegmentPass } from "./launchdarkly-segments.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { asRecord, stringField } from "./unknown-record.ts";

const SERVICE_ID = "launchdarkly";
const CURSOR_PREFIX = "nimbus-launchdarkly1:";
const DEFAULT_BASE = "https://app.launchdarkly.com";
const PAGE_SIZE = 100;
const MAX_PAGES_PER_PROJECT = 20;

type LaunchdarklyCursorV1 = { pass: number };

function pass1Cursor(): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { pass: 1 } satisfies LaunchdarklyCursorV1);
}

export type LaunchdarklySyncableOptions = {
  ensureLaunchdarklyMcpRunning: () => Promise<void>;
  /** Phase 8 S2b: also read segments and experiments (production registration sets it). */
  catalog?: boolean;
};

interface LaunchdarklyCreds {
  readonly token: string;
  readonly baseUrl: string;
  readonly projectKey: string | null;
}

async function loadCreds(ctx: SyncContext): Promise<LaunchdarklyCreds | null> {
  const token = (await ctx.getSecret("token"))?.trim() ?? "";
  if (token === "") {
    return null;
  }
  const baseRaw = (await ctx.getSecret("base_url"))?.trim() ?? "";
  const projectRaw = (await ctx.getSecret("project_key"))?.trim() ?? "";
  return {
    token,
    baseUrl: baseRaw === "" ? DEFAULT_BASE : baseRaw,
    projectKey: projectRaw === "" ? null : projectRaw,
  };
}

function ldGet(ctx: SyncContext, creds: LaunchdarklyCreds, path: string) {
  return connectorFetch(ctx, SERVICE_ID, `${creds.baseUrl}/api/v2${path}`, {
    headers: { Authorization: creds.token, Accept: "application/json" },
  });
}

function extractItems(parsed: unknown): unknown[] {
  const root = asRecord(parsed) ?? {};
  const items = root["items"];
  return Array.isArray(items) ? items : [];
}

function extractProjectKeys(parsed: unknown): string[] {
  const out: string[] = [];
  for (const p of extractItems(parsed)) {
    const row = asRecord(p);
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

function flagsPath(projectKey: string, offset: number): string {
  const params = new URLSearchParams({
    summary: "true",
    limit: String(PAGE_SIZE),
    offset: String(offset),
  });
  return `/flags/${encodeURIComponent(projectKey)}?${params.toString()}`;
}

function upsertFlags(
  ctx: SyncContext,
  creds: LaunchdarklyCreds,
  projectKey: string,
  flags: readonly unknown[],
  now: number,
): number {
  return upsertMapped(ctx, flags, (f) =>
    mapLaunchDarklyFlagToItem(f, {
      baseUrl: creds.baseUrl,
      projectKey,
      syncedAt: now,
    }),
  );
}

type ProjectKeysOutcome =
  | { readonly keys: string[]; readonly bytes: number }
  | { readonly error: FailedRequest; readonly bytes: number };

async function resolveProjectKeys(
  ctx: SyncContext,
  creds: LaunchdarklyCreds,
): Promise<ProjectKeysOutcome> {
  if (creds.projectKey === null) {
    const outcome = await ldGet(ctx, creds, "/projects");
    if (outcome.kind === "ok") {
      return { keys: extractProjectKeys(outcome.parsed), bytes: outcome.bytes };
    }
    return { error: outcome, bytes: outcome.bytes };
  }
  return { keys: [creds.projectKey], bytes: 0 };
}

async function syncProjectFlags(
  ctx: SyncContext,
  creds: LaunchdarklyCreds,
  projectKey: string,
  now: number,
): Promise<{ upserted: number; bytes: number; envs: LdProjectEnvironments }> {
  // The owner named the project: its first flags page is then the run's main request.
  const configured = creds.projectKey !== null;
  let upserted = 0;
  let bytes = 0;
  let complete = false;
  for (let page = 0; page < MAX_PAGES_PER_PROJECT; page += 1) {
    const outcome = await ldGet(ctx, creds, flagsPath(projectKey, page * PAGE_SIZE));
    bytes += outcome.bytes;
    if (outcome.kind !== "ok") {
      if (configured && page === 0) {
        throw requestFailed("launchdarkly flags", outcome);
      }
      break;
    }
    // A page without an `items` array is a failure, never a short (complete) page.
    if (!Array.isArray(asRecord(outcome.parsed)?.["items"])) {
      if (configured && page === 0) {
        throw unexpectedAnswer("launchdarkly flags");
      }
      break;
    }
    const flags = extractItems(outcome.parsed);
    upserted += upsertFlags(ctx, creds, projectKey, flags, now);
    if (flags.length < PAGE_SIZE) {
      complete = true;
      break;
    }
  }
  const envs = { key: projectKey, flagsComplete: complete };
  return { upserted, bytes, envs };
}

export function createLaunchdarklySyncable(options: LaunchdarklySyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureLaunchdarklyMcpRunning();
      const creds = await loadCreds(ctx);
      if (creds === null) {
        return syncNoopResult(cursor, t0);
      }

      const resolved = await resolveProjectKeys(ctx, creds);
      let totalBytes = resolved.bytes;
      if ("error" in resolved) {
        throw requestFailed("launchdarkly projects", resolved.error);
      }

      const now = Date.now();
      let totalUpserted = 0;
      let totalDeleted = 0;
      const projects: LdProjectEnvironments[] = [];
      for (const projectKey of resolved.keys) {
        const result = await syncProjectFlags(ctx, creds, projectKey, now); // NOSONAR S9382: one project at a time through the shared LaunchDarkly rate limiter - each project paginates its flags (until a short page) and the project list is uncapped
        totalUpserted += result.upserted;
        totalBytes += result.bytes;
        projects.push(result.envs);
      }
      // Phase 8 S2b: segments and experiments, an optional pass that never fails the flag sync.
      if (options.catalog === true) {
        const catalog = await runLaunchdarklySegmentPass(ctx, {
          base: creds.baseUrl,
          token: creds.token,
          projects,
        });
        totalUpserted += catalog.upserted;
        totalDeleted += catalog.deleted;
        totalBytes += catalog.bytes;
      }

      return {
        ...syncPassCursorSuccess(t0, totalBytes, pass1Cursor(), totalUpserted),
        itemsDeleted: totalDeleted,
      };
    },
  };
}

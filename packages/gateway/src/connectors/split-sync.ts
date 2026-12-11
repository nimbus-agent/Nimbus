import {
  syncPassCursorHttpEmpty,
  syncPassCursorParseEmpty,
  syncPassCursorSuccess,
} from "../sync/pass-cursor-sync-result.ts";
import { type Syncable, type SyncContext, type SyncResult, syncNoopResult } from "../sync/types.ts";
import { connectorFetch, type FetchOutcome } from "./_lib/fetch-outcome.ts";
import { upsertMapped } from "./_lib/paginated-sync.ts";
import { type FlagChange, optionalRead, recordFlagChange } from "./flag-change.ts";
import { encodeNimbusJsonCursor } from "./nimbus-json-cursor.ts";
import { envKey, type SplitEnvState, splitEnvState } from "./split-env-state.ts";
import { mapSplitToItem, type SplitRollout } from "./split-flag-mapping.ts";
import { asRecord, numberField, stringField } from "./unknown-record.ts";

const SERVICE_ID = "split";
const CURSOR_PREFIX = "nimbus-split1:";
/** Split's Admin API: SaaS only, the same fixed host the connector uses (no override). */
const API_BASE = "https://api.split.io/internal/api/v2";
/** Split's own page cap for the split list. */
const PAGE_SIZE = 50;
/** Pages per workspace (1,000 splits, the connector's search bound) and workspaces per pass. */
export const SPLIT_MAX_PAGES_PER_WORKSPACE = 20;
export const SPLIT_MAX_WORKSPACES = 50;
/**
 * Environments per workspace whose definitions are read for change times and (Phase 8 S2d) rollout
 * state: with the page cap, at most 200 extra requests a workspace under Split's 60-a-minute limit. A
 * split past the caps has no recorded change time, and a workspace with more environments than this
 * has no complete rollout state (so no Split flag in it is ever judged stale).
 */
export const SPLIT_MAX_ENVIRONMENTS = 10;

type SplitCursorV1 = { pass: number };

function pass1Cursor(): string {
  return encodeNimbusJsonCursor(CURSOR_PREFIX, { pass: 1 } satisfies SplitCursorV1);
}

export type SplitSyncableOptions = {
  ensureSplitMcpRunning: () => Promise<void>;
};

function splitGet(ctx: SyncContext, apiKey: string, path: string) {
  return connectorFetch(ctx, SERVICE_ID, `${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
  });
}

interface SplitWorkspace {
  readonly id: string;
  readonly name: string;
}

function objectsOf(parsed: unknown): unknown[] {
  const list = asRecord(parsed)?.["objects"];
  return Array.isArray(list) ? list : [];
}

function extractWorkspaces(parsed: unknown): SplitWorkspace[] {
  const out: SplitWorkspace[] = [];
  for (const w of objectsOf(parsed)) {
    const row = asRecord(w);
    const id = row === undefined ? undefined : stringField(row, "id");
    if (row === undefined || id === undefined || id === "") continue;
    out.push({ id, name: stringField(row, "name") ?? id });
    if (out.length === SPLIT_MAX_WORKSPACES) break;
  }
  return out;
}

/** A present `totalCount`: a finite number >= 0, or BAD when present but unreadable. */
const BAD_TOTAL = -1;
function totalOf(root: Record<string, unknown> | undefined): number | undefined {
  const t = root?.["totalCount"];
  if (t === undefined || t === null) return undefined;
  return typeof t === "number" && Number.isFinite(t) && t >= 0 ? t : BAD_TOTAL;
}

/**
 * Pages one Split list (`offset`/`limit`) until a short page, the `totalCount` or the page cap,
 * handing each page's objects to `onPage`. A failing page, or a body without an `objects` array, ends
 * the walk. `complete` (Phase 8 S2d) is true only when the list was read in full: with a `totalCount`
 * (the highest seen), when `seen` reached it; without one, on a short page. A failure, an unreadable
 * `totalCount`, a short page under the total, or the page cap is incomplete.
 */
async function walkPages(
  ctx: SyncContext,
  apiKey: string,
  pathFor: (offset: number) => string,
  onPage: (objects: unknown[]) => void,
  get: (path: string) => Promise<FetchOutcome> = (path) => splitGet(ctx, apiKey, path),
): Promise<{ bytes: number; complete: boolean }> {
  let bytes = 0;
  let seen = 0;
  let total: number | undefined;
  let unreadableTotal = false;
  for (let page = 0; page < SPLIT_MAX_PAGES_PER_WORKSPACE; page += 1) {
    const outcome = await get(pathFor(page * PAGE_SIZE)); // NOSONAR S9382: page by page through the shared Split rate limiter, until a short page or the total
    bytes += outcome.bytes;
    if (outcome.kind !== "ok") return { bytes, complete: false };
    const root = asRecord(outcome.parsed);
    const objects = root?.["objects"];
    if (!Array.isArray(objects)) return { bytes, complete: false };
    seen += objects.length;
    onPage(objects);
    const t = totalOf(root);
    if (t === BAD_TOTAL) unreadableTotal = true;
    else if (t !== undefined) total = Math.max(total ?? 0, t);
    if (objects.length < PAGE_SIZE || (total !== undefined && seen >= total)) {
      const full = total === undefined ? objects.length < PAGE_SIZE : seen >= total;
      return { bytes, complete: full && !unreadableTotal };
    }
  }
  return { bytes, complete: false };
}

function pageParams(offset: number): string {
  return new URLSearchParams({ offset: String(offset), limit: String(PAGE_SIZE) }).toString();
}

/**
 * A workspace's environments: a bare array or `objects`, capped; an id-less entry is skipped.
 * `complete` (Phase 8 S2d) is false for any other body, a skipped entry, no environment, more than
 * the cap, or a `totalCount` above the returned length (a truncated list).
 */
function extractEnvironments(parsed: unknown): { envs: SplitWorkspace[]; complete: boolean } {
  const root = Array.isArray(parsed) ? undefined : asRecord(parsed);
  const list = Array.isArray(parsed) ? parsed : root?.["objects"];
  if (!Array.isArray(list)) return { envs: [], complete: false };
  const t = totalOf(root);
  let complete =
    list.length > 0 &&
    list.length <= SPLIT_MAX_ENVIRONMENTS &&
    (t === undefined || (t !== BAD_TOTAL && t <= list.length));
  const out: SplitWorkspace[] = [];
  for (const e of list) {
    const row = asRecord(e);
    const id = row === undefined ? undefined : stringField(row, "id");
    if (row === undefined || id === undefined || id === "") {
      complete = false;
      continue;
    }
    out.push({ id, name: stringField(row, "name") ?? id });
    if (out.length === SPLIT_MAX_ENVIRONMENTS) break;
  }
  return { envs: out, complete };
}

const POISONED = "poisoned";
type Slot = SplitEnvState | typeof POISONED;

/** Records one copy of a split's state in one environment; a null or disagreeing copy poisons the slot. */
function recordState(
  slots: Map<string, Map<string, Slot>>,
  name: string,
  key: string,
  def: unknown,
) {
  // No readable change time here means the split's age is unknown in this environment: no state.
  const at = asRecord(def)?.["lastUpdateTime"];
  const state = typeof at === "number" && Number.isFinite(at) ? splitEnvState(def) : null;
  const perEnv = slots.get(name) ?? new Map<string, Slot>();
  slots.set(name, perEnv);
  const prev = perEnv.get(key);
  if (prev === undefined) perEnv.set(key, state ?? POISONED);
  else if (prev !== POISONED && (state?.killed !== prev.killed || state.single !== prev.single)) {
    perEnv.set(key, POISONED);
  }
}

/** Per split, the states it has and whether it has one in every environment of a complete read. */
function rolloutOf(
  slots: Map<string, Map<string, Slot>>,
  envs: readonly SplitWorkspace[],
  workspaceComplete: boolean,
): Map<string, SplitRollout> {
  const out = new Map<string, SplitRollout>();
  for (const [name, perEnv] of slots) {
    const states: Record<string, SplitEnvState> = {};
    for (const [key, slot] of perEnv) if (slot !== POISONED) states[key] = slot;
    const complete =
      workspaceComplete && envs.every((e) => Object.hasOwn(states, envKey(e.name, e.id)));
    out.set(name, { states, complete });
  }
  return out;
}

/**
 * Per split name, the latest `lastUpdateTime` (epoch ms) across the workspace's environments, read
 * from each environment's definition list, and (Phase 8 S2d) its reduced rollout state in each. A
 * failing call leaves the affected splits without a time and makes every split's rollout incomplete;
 * the other environments still give their times.
 */
async function readChanges(
  ctx: SyncContext,
  apiKey: string,
  ws: SplitWorkspace,
): Promise<{
  changes: Map<string, FlagChange>;
  rollout: Map<string, SplitRollout>;
  bytes: number;
}> {
  const changes = new Map<string, FlagChange>();
  const slots = new Map<string, Map<string, Slot>>();
  const wsPath = encodeURIComponent(ws.id);
  const optionalGet = (path: string) => optionalRead(() => splitGet(ctx, apiKey, path));
  const envs = await optionalGet(`/environments/ws/${wsPath}`);
  let bytes = envs.bytes;
  if (envs.kind !== "ok") return { changes, rollout: new Map(), bytes };
  const listed = extractEnvironments(envs.parsed);
  let complete = listed.complete;
  for (const env of listed.envs) {
    const base = `/splits/ws/${wsPath}/environments/${encodeURIComponent(env.id)}`;
    const key = envKey(env.name, env.id);
    const record = (objects: unknown[]): void => {
      for (const d of objects) {
        const row = asRecord(d);
        const name = row === undefined ? undefined : stringField(row, "name");
        if (row === undefined || name === undefined || name === "") continue;
        recordFlagChange(changes, name, env.name, numberField(row, "lastUpdateTime") ?? null);
        recordState(slots, name, key, row);
      }
    };
    // One environment at a time through the shared Split rate limiter; capped at SPLIT_MAX_ENVIRONMENTS.
    const pathFor = (o: number): string => `${base}?${pageParams(o)}`;
    const walk = await walkPages(ctx, apiKey, pathFor, record, optionalGet); // NOSONAR S9382: one environment at a time through the shared Split rate limiter
    bytes += walk.bytes;
    complete &&= walk.complete;
  }
  return { changes, rollout: rolloutOf(slots, listed.envs, complete), bytes };
}

async function syncWorkspace(
  ctx: SyncContext,
  apiKey: string,
  ws: SplitWorkspace,
  now: number,
): Promise<{ upserted: number; bytes: number }> {
  const read = await readChanges(ctx, apiKey, ws);
  let upserted = 0;
  const listBase = `/splits/ws/${encodeURIComponent(ws.id)}`;
  const { bytes } = await walkPages(
    ctx,
    apiKey,
    (o) => `${listBase}?${pageParams(o)}`,
    (objects) => {
      upserted += upsertMapped(ctx, objects, (s) =>
        mapSplitToItem(s, {
          workspaceId: ws.id,
          workspaceName: ws.name,
          syncedAt: now,
          changes: read.changes,
          rollout: read.rollout,
        }),
      );
    },
  );
  return { upserted, bytes: read.bytes + bytes };
}

export function createSplitSyncable(options: SplitSyncableOptions): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 10 * 60 * 1000,
    initialSyncDepthDays: 30,
    async sync(ctx: SyncContext, cursor: string | null): Promise<SyncResult> {
      const t0 = performance.now();
      await options.ensureSplitMcpRunning();
      const apiKey = (await ctx.getSecret("api_key"))?.trim() ?? "";
      if (apiKey === "") return syncNoopResult(cursor, t0);

      const workspaces = await splitGet(
        ctx,
        apiKey,
        `/workspaces?limit=${String(SPLIT_MAX_WORKSPACES)}`,
      );
      let totalBytes = workspaces.bytes;
      if (workspaces.kind !== "ok") {
        return workspaces.kind === "http_error"
          ? syncPassCursorHttpEmpty(t0, totalBytes, cursor, pass1Cursor())
          : syncPassCursorParseEmpty(t0, totalBytes, pass1Cursor());
      }

      const now = Date.now();
      let totalUpserted = 0;
      for (const ws of extractWorkspaces(workspaces.parsed)) {
        const result = await syncWorkspace(ctx, apiKey, ws, now); // NOSONAR S9382: one workspace at a time through the shared Split rate limiter; the list is capped at SPLIT_MAX_WORKSPACES
        totalUpserted += result.upserted;
        totalBytes += result.bytes;
      }
      return syncPassCursorSuccess(t0, totalBytes, pass1Cursor(), totalUpserted);
    },
  };
}

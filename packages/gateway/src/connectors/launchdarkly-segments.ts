// Phase 8 S2b: LaunchDarkly segments and experiments, an optional second pass of the LaunchDarkly sync.
// Per project, per environment (the flag summaries' environment keys, sorted, at most 10):
// `GET /api/v2/segments/{p}/{e}` and `GET /api/v2/projects/{p}/environments/{e}/experiments`, with
// `LD-API-Version: 20240415` (stable pagination). Every request goes through `optionalRead`, so a 403
// (no Experimentation), a 404 or a thrown request never stops flag indexing.
//
// Pruning never happens on doubt: a project's segments or experiments are pruned (by `externalIdPrefix`
// `<project>:`) only when its flag pages read completely, its environment list is non-empty and within
// the cap, and every page of that type was read and validated (an `items` array). No member key of a
// segment is stored, only counts.

import type { SyncContext } from "../sync/types.ts";
import { connectorFetch, type FetchOutcome } from "./_lib/fetch-outcome.ts";
import { optionalRead } from "./flag-change.ts";
import { asRecord, stringField } from "./unknown-record.ts";

const SERVICE_ID = "launchdarkly";
export const LD_CATALOG_MAX_ENVIRONMENTS = 10;
export const LD_CATALOG_PAGE_SIZE = 50;
export const LD_CATALOG_MAX_PAGES = 10;
const API_VERSION = "20240415";
const TIMEOUT_MS = 30_000;

type FetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type LdProjectEnvironments = {
  readonly key: string;
  /** The project's flag pages read without an error or the page cap. */
  readonly flagsComplete: boolean;
};

export type LdSegmentPassDeps = {
  readonly base: string;
  readonly token: string;
  readonly projects: readonly LdProjectEnvironments[];
  readonly fetchFn?: FetchFn;
};

type Row = {
  externalId: string;
  title: string;
  metadata: Record<string, unknown>;
  modifiedAt: number;
};

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strings = (v: unknown): string[] => arr(v).filter((x): x is string => typeof x === "string");
/** UTF-16 code-unit order — what a comparator-less `.sort()` uses, kept so the capped key set is unchanged. */
const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : Number(a > b));

/** Member keys of `includedContexts` / `excludedContexts` entries (each `{ contextKind, values }`): counted, never stored. */
function contextTargets(v: unknown): number {
  return arr(v).reduce<number>((n, t) => n + arr(asRecord(t)?.["values"]).length, 0);
}

function segmentRow(raw: unknown, project: string, env: string): Row | null {
  const r = asRecord(raw);
  const key = r === undefined ? undefined : stringField(r, "key");
  if (r === undefined || key === undefined || key === "") return null;
  const unbounded = r["unbounded"] === true;
  const meta = asRecord(r["_unboundedMetadata"]) ?? {};
  const updated = num(r["lastModifiedDate"]);
  const created = num(r["creationDate"]);
  return {
    externalId: `${project}:${env}:${key}`,
    title: stringField(r, "name") ?? key,
    modifiedAt: updated ?? created ?? Date.now(),
    metadata: {
      key,
      name: stringField(r, "name") ?? key,
      project_key: project,
      environment_key: env,
      tags: strings(r["tags"]),
      unbounded,
      included_count: unbounded
        ? (num(meta["includedCount"]) ?? 0)
        : arr(r["included"]).length + contextTargets(r["includedContexts"]),
      excluded_count: unbounded
        ? (num(meta["excludedCount"]) ?? 0)
        : arr(r["excluded"]).length + contextTargets(r["excludedContexts"]),
      rule_count: arr(r["rules"]).length,
      created_at: created,
      updated_at: updated,
    },
  };
}

function experimentRow(raw: unknown, project: string, env: string): Row | null {
  const r = asRecord(raw);
  const key = r === undefined ? undefined : stringField(r, "key");
  if (r === undefined || key === undefined || key === "") return null;
  const it = asRecord(r["currentIteration"]) ?? {};
  const created = num(r["_creationDate"]);
  return {
    externalId: `${project}:${env}:${key}`,
    title: stringField(r, "name") ?? key,
    modifiedAt: num(it["startedAt"]) ?? created ?? Date.now(),
    metadata: {
      key,
      name: stringField(r, "name") ?? key,
      project_key: project,
      environment_key: env,
      status: typeof it["status"] === "string" ? it["status"] : "not_started",
      flags: Object.keys(asRecord(it["flags"]) ?? {}),
      hypothesis: typeof it["hypothesis"] === "string" ? it["hypothesis"] : null,
      started_at: num(it["startedAt"]),
      ended_at: num(it["endedAt"]),
      created_at: created,
      archived: r["archivedDate"] !== undefined && r["archivedDate"] !== null,
    },
  };
}

/** Every page of one list, or `complete: false` on an error, an unvalidated page or the page cap. */
async function readList(
  ctx: SyncContext,
  deps: LdSegmentPassDeps,
  path: string,
): Promise<{ items: unknown[]; complete: boolean; bytes: number }> {
  const items: unknown[] = [];
  let bytes = 0;
  for (let page = 0; page < LD_CATALOG_MAX_PAGES; page += 1) {
    const q = new URLSearchParams({
      limit: String(LD_CATALOG_PAGE_SIZE),
      offset: String(page * LD_CATALOG_PAGE_SIZE),
    });
    if (path.endsWith("/experiments")) q.set("lifecycleState", "active");
    const out: FetchOutcome = await optionalRead(() =>
      connectorFetch(
        ctx,
        SERVICE_ID,
        `${deps.base}/api/v2${path}?${q.toString()}`,
        {
          headers: {
            Authorization: deps.token,
            Accept: "application/json",
            "LD-API-Version": API_VERSION,
          },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
        deps.fetchFn,
      ),
    );
    bytes += out.bytes;
    const pageItems = out.kind === "ok" ? asRecord(out.parsed)?.["items"] : undefined;
    if (!Array.isArray(pageItems)) return { items, complete: false, bytes };
    items.push(...pageItems);
    if (pageItems.length < LD_CATALOG_PAGE_SIZE) return { items, complete: true, bytes };
  }
  return { items, complete: false, bytes };
}

function upsertRows(ctx: SyncContext, type: string, rows: readonly Row[], now: number): void {
  ctx.writeBatch(() => {
    for (const r of rows) {
      ctx.upsertItem({
        service: SERVICE_ID,
        type,
        externalId: r.externalId,
        title: r.title,
        bodyPreview: "",
        url: null,
        canonicalUrl: null,
        modifiedAt: r.modifiedAt,
        authorId: null,
        metadata: r.metadata,
        pinned: false,
        syncedAt: now,
      });
    }
  });
}

type Kind = {
  readonly type: "segment" | "experiment";
  readonly path: (p: string, e: string) => string;
  readonly row: (raw: unknown, p: string, e: string) => Row | null;
};

const KINDS: readonly Kind[] = [
  {
    type: "segment",
    path: (p, e) => `/segments/${encodeURIComponent(p)}/${encodeURIComponent(e)}`,
    row: segmentRow,
  },
  {
    type: "experiment",
    path: (p, e) =>
      `/projects/${encodeURIComponent(p)}/environments/${encodeURIComponent(e)}/experiments`,
    row: experimentRow,
  },
];

type ProjectEnvs = { readonly keys: readonly string[]; readonly complete: boolean };

/**
 * The project's environments from its own list (not from its flags, which miss every environment of
 * a project whose flags are all archived). Complete only when the list read in full, every entry had
 * a key and there were at most LD_CATALOG_MAX_ENVIRONMENTS of them.
 */
async function projectEnvironments(
  ctx: SyncContext,
  deps: LdSegmentPassDeps,
  key: string,
): Promise<ProjectEnvs & { bytes: number }> {
  const list = await readList(ctx, deps, `/projects/${encodeURIComponent(key)}/environments`);
  const keys = list.items.flatMap((e) => {
    const k = asRecord(e)?.["key"];
    return typeof k === "string" && k !== "" ? [k] : [];
  });
  const complete =
    list.complete &&
    keys.length === list.items.length &&
    keys.length <= LD_CATALOG_MAX_ENVIRONMENTS;
  return {
    keys: [...keys].sort(compareCodeUnits).slice(0, LD_CATALOG_MAX_ENVIRONMENTS),
    complete,
    bytes: list.bytes,
  };
}

async function syncKind(
  ctx: SyncContext,
  deps: LdSegmentPassDeps,
  project: LdProjectEnvironments,
  projectEnvs: ProjectEnvs,
  kind: Kind,
  now: number,
): Promise<{ upserted: number; deleted: number; bytes: number }> {
  const envs = projectEnvs.keys;
  const rows: Row[] = [];
  let complete = project.flagsComplete && projectEnvs.complete && envs.length > 0;
  let bytes = 0;
  for (const env of envs) {
    const list = await readList(ctx, deps, kind.path(project.key, env)); // NOSONAR S9382: one environment at a time through the shared LaunchDarkly rate limiter
    bytes += list.bytes;
    complete &&= list.complete;
    for (const raw of list.items) {
      const r = kind.row(raw, project.key, env);
      if (r !== null) rows.push(r);
    }
  }
  upsertRows(ctx, kind.type, rows, now);
  const deleted = complete
    ? ctx.replaceItemSet(
        kind.type,
        rows.map((r) => r.externalId),
        { externalIdPrefix: `${project.key}:` },
      )
    : 0;
  return { upserted: rows.length, deleted, bytes };
}

export async function runLaunchdarklySegmentPass(
  ctx: SyncContext,
  deps: LdSegmentPassDeps,
): Promise<{ upserted: number; deleted: number; bytes: number }> {
  const now = Date.now();
  const total = { upserted: 0, deleted: 0, bytes: 0 };
  for (const project of deps.projects) {
    const envs = await projectEnvironments(ctx, deps, project.key); // NOSONAR S9382: sequential through the shared rate limiter
    total.bytes += envs.bytes;
    for (const kind of KINDS) {
      const r = await syncKind(ctx, deps, project, envs, kind, now); // NOSONAR S9382: sequential through the shared rate limiter
      total.upserted += r.upserted;
      total.deleted += r.deleted;
      total.bytes += r.bytes;
    }
  }
  return total;
}

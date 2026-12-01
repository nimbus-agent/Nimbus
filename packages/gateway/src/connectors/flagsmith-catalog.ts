// Phase 8 S2b: Flagsmith environments and project segments, an optional pass of the Flagsmith sync.
// Environments are items keyed by their numeric id; the environment `api_key` (what the featurestates
// endpoint is addressed by) is never stored. Segments are the project's own
// (`include_feature_specific=false`). Every request goes through `optionalRead`, so a failure never
// stops flag indexing, and a type is pruned (by `externalIdPrefix` `<projectId>:`) only after a
// complete read: environments when the environment list itself was complete, segments when every
// segment page read and validated within the page cap.

import type { SyncContext } from "../sync/types.ts";
import type { FetchOutcome } from "./_lib/fetch-outcome.ts";
import { optionalRead } from "./flag-change.ts";
import { asRecord, numberField, stringField } from "./unknown-record.ts";

const SERVICE_ID = "flagsmith";
export const FLAGSMITH_SEGMENT_MAX_PAGES = 10;
const PAGE_SIZE = 100;

export type FlagsmithCatalogDeps = {
  /** A GET of `/api/v1<path>` with the connector's credential (the sync's own `fsGet`). */
  readonly get: (path: string) => Promise<FetchOutcome>;
  readonly project: { readonly id: number; readonly name: string };
  readonly environments: readonly {
    readonly id: number;
    readonly name: string;
    readonly description: string | null;
  }[];
  readonly environmentsComplete: boolean;
};

type Row = {
  externalId: string;
  title: string;
  metadata: Record<string, unknown>;
  modifiedAt: number;
};

function upsert(ctx: SyncContext, type: string, rows: readonly Row[], now: number): void {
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

const parseTime = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

function segmentRow(raw: unknown, projectId: number, now: number): Row | null {
  const r = asRecord(raw);
  const id = r === undefined ? undefined : numberField(r, "id");
  if (r === undefined || id === undefined) return null;
  const name = stringField(r, "name") ?? String(id);
  const created = parseTime(r["created_at"]);
  const updated = parseTime(r["updated_at"]);
  return {
    externalId: `${String(projectId)}:${String(id)}`,
    title: name,
    modifiedAt: updated ?? created ?? now,
    metadata: {
      id,
      name,
      description: stringField(r, "description") ?? null,
      project_id: projectId,
      rule_count: Array.isArray(r["rules"]) ? r["rules"].length : 0,
      created_at: created,
      updated_at: updated,
    },
  };
}

async function readSegments(
  deps: FlagsmithCatalogDeps,
  now: number,
): Promise<{ rows: Row[]; complete: boolean; bytes: number }> {
  const rows: Row[] = [];
  let bytes = 0;
  for (let page = 1; page <= FLAGSMITH_SEGMENT_MAX_PAGES; page += 1) {
    const q = new URLSearchParams({
      page_size: String(PAGE_SIZE),
      page: String(page),
      include_feature_specific: "false",
    });
    const path = `/projects/${encodeURIComponent(String(deps.project.id))}/segments/?${q.toString()}`;
    const out = await optionalRead(() => deps.get(path)); // NOSONAR S9382: page by page through the shared Flagsmith rate limiter
    bytes += out.bytes;
    const root = out.kind === "ok" ? asRecord(out.parsed) : undefined;
    const results = root?.["results"];
    if (!Array.isArray(results)) return { rows, complete: false, bytes };
    for (const raw of results) {
      const r = segmentRow(raw, deps.project.id, now);
      if (r !== null) rows.push(r);
    }
    if (root?.["next"] === null || root?.["next"] === undefined) {
      return { rows, complete: true, bytes };
    }
  }
  return { rows, complete: false, bytes };
}

export async function runFlagsmithCatalogPass(
  ctx: SyncContext,
  deps: FlagsmithCatalogDeps,
): Promise<{ upserted: number; deleted: number; bytes: number }> {
  const now = Date.now();
  const prefix = { externalIdPrefix: `${String(deps.project.id)}:` };
  const envRows: Row[] = deps.environments.map((e) => ({
    externalId: `${String(deps.project.id)}:${String(e.id)}`,
    title: e.name,
    modifiedAt: now,
    metadata: {
      id: e.id,
      name: e.name,
      description: e.description,
      project_id: deps.project.id,
      project_name: deps.project.name,
    },
  }));
  upsert(ctx, "environment", envRows, now);
  let deleted =
    deps.environmentsComplete && envRows.length > 0
      ? ctx.replaceItemSet(
          "environment",
          envRows.map((r) => r.externalId),
          prefix,
        )
      : 0;
  const seg = await readSegments(deps, now);
  upsert(ctx, "segment", seg.rows, now);
  if (seg.complete) {
    deleted += ctx.replaceItemSet(
      "segment",
      seg.rows.map((r) => r.externalId),
      prefix,
    );
  }
  return { upserted: envRows.length + seg.rows.length, deleted, bytes: seg.bytes };
}

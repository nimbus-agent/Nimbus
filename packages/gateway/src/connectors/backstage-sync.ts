// Phase 8 S1c: the read-only Backstage connector. A gateway-only sync (no MCP server: gateway syncs
// call REST directly) over a self-hosted Backstage catalog API, `GET <base>/api/catalog/entities/by-query`
// with a bearer token from the Vault. Each Component, System and Group becomes one
// `backstage:catalog_entity` item holding only the fields the service view reads (no description, no
// raw annotations), mapped by the same `entityOf` that reads `catalog-info.yaml`.
//
// Failure never empties the catalog: every page is read and validated before anything is written,
// so any failure throws with the previous items untouched, and a run cut short (a repeated cursor,
// the page cap, the entity cap) upserts what it read but never prunes. Error messages are fixed
// strings, never a response or request text (the base URL is a Vault value).

import { RAW_META_MAX_BYTES } from "../index/constants.ts";
import { type CatalogEntity, entityOf } from "../servicecatalog/catalog-info.ts";
import {
  RateLimitError,
  retryAfterDateFromHeader,
  type Syncable,
  type SyncContext,
  type SyncResult,
  UnauthenticatedError,
} from "../sync/types.ts";
import { safeBase } from "./safe-base-url.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";

const SERVICE_ID = "backstage";
export const BACKSTAGE_ITEM_TYPE = "catalog_entity";
export const BACKSTAGE_PAGE_SIZE = 500;
export const BACKSTAGE_MAX_PAGES = 10;
export const BACKSTAGE_MAX_ENTITIES = 5_000;
export const BACKSTAGE_PAGE_MAX_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const KINDS = ["component", "system", "group"] as const;
const KEPT_KINDS: ReadonlySet<string> = new Set(["Component", "System", "Group"]);

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export type BackstageSyncOptions = { readonly fetchImpl?: FetchFn };

type Page = { readonly items: readonly unknown[]; readonly nextCursor: string | null };

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** The body as text, refused once it passes the byte cap (read in chunks, never buffered unbounded). */
async function readCapped(res: Response): Promise<string> {
  if (res.body === null) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Chunks arrive in order; leaving the loop early (the cap) cancels the stream.
  for await (const value of res.body as unknown as AsyncIterable<Uint8Array>) {
    total += value.byteLength;
    if (total > BACKSTAGE_PAGE_MAX_BYTES) throw new Error("backstage: page over the size cap");
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function parsePage(text: string): Page {
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    throw new Error("backstage: response is not a catalog page");
  }
  if (!isObj(body) || !Array.isArray(body["items"])) {
    throw new Error("backstage: response is not a catalog page");
  }
  const info = isObj(body["pageInfo"]) ? body["pageInfo"] : {};
  const next = info["nextCursor"];
  // An absent (or null) cursor ends the read; any other non-string is a page we cannot trust, and
  // reading it as "last page" would prune everything after it.
  if (next !== undefined && next !== null && typeof next !== "string") {
    throw new Error("backstage: response is not a catalog page");
  }
  return {
    items: body["items"],
    nextCursor: typeof next === "string" && next !== "" ? next : null,
  };
}

function pageUrl(root: string, cursor: string | null): string {
  const q = new URLSearchParams();
  if (cursor === null) {
    for (const k of KINDS) q.append("filter", `kind=${k}`);
  } else {
    q.set("cursor", cursor);
  }
  q.set("limit", String(BACKSTAGE_PAGE_SIZE));
  return `${root}/api/catalog/entities/by-query?${q.toString()}`;
}

async function fetchPage(
  root: string,
  token: string,
  cursor: string | null,
  fetchImpl: FetchFn | undefined,
): Promise<{ page: Page; bytes: number }> {
  let res: Response;
  try {
    res = await fetchSameOriginOnly(
      pageUrl(root, cursor),
      {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
      fetchImpl,
    );
  } catch {
    throw new Error("backstage: catalog request failed");
  }
  if (res.status === 401 || res.status === 403) {
    throw new UnauthenticatedError(`backstage: ${String(res.status)}`);
  }
  if (res.status === 429) {
    throw new RateLimitError(
      retryAfterDateFromHeader(res.headers.get("retry-after"), 60),
      "backstage: rate limited (429)",
    );
  }
  if (!res.ok) throw new Error("backstage: catalog request failed");
  const text = await readCapped(res);
  return { page: parsePage(text), bytes: text.length };
}

function itemMetadata(e: CatalogEntity): Record<string, unknown> {
  return {
    kind: e.kind,
    namespace: e.namespace,
    name: e.name,
    owner: e.owner,
    system: e.system,
    lifecycle: e.lifecycle,
    repos: e.repos,
  };
}

/** `<kind>:<namespace>/<name>`, lower-cased: the entity ref Backstage itself compares case-insensitively. */
export function backstageEntityRef(e: Pick<CatalogEntity, "kind" | "namespace" | "name">): string {
  return `${e.kind}:${e.namespace}/${e.name}`.toLowerCase();
}

type Collected = {
  rows: { entity: CatalogEntity; metadata: Record<string, unknown> }[];
  malformed: number;
  oversized: number;
  bytes: number;
  truncated: string | undefined;
};

/** Adds a page's kept entities to `out`; sets `out.truncated` when the entity cap is hit. */
function addItems(out: Collected, items: readonly unknown[]): void {
  for (const raw of items) {
    const r = entityOf(raw);
    if (r.kind === "error") out.malformed += 1;
    if (r.kind !== "entity" || !KEPT_KINDS.has(r.entity.kind)) continue;
    const metadata = itemMetadata(r.entity);
    if (Buffer.byteLength(JSON.stringify(metadata)) > RAW_META_MAX_BYTES) {
      out.oversized += 1;
      continue;
    }
    if (out.rows.length >= BACKSTAGE_MAX_ENTITIES) {
      out.truncated = "entity cap";
      return;
    }
    out.rows.push({ entity: r.entity, metadata });
  }
}

/** Why a finished read must not prune, or undefined when it may. */
function holdReason(c: Collected): string | undefined {
  if (c.truncated !== undefined) return c.truncated;
  // A complete read that came back empty, or with entities `entityOf` could not read, does not
  // prune: Backstage's permission framework filters a narrowed token's results to `[]` rather than
  // refusing, and a custom apiVersion would read as "every entity is gone".
  if (c.rows.length === 0) return "empty catalog";
  if (c.malformed > 0) return "unreadable entities";
  // An entity skipped for size is still in the catalog: pruning would delete its stored row.
  if (c.oversized > 0) return "oversized entities";
  return undefined;
}

/** The one-line preview of an entity row. */
function previewOf(e: CatalogEntity): string {
  const owner = e.owner === null ? "" : ` owned by ${e.owner}`;
  return `${e.kind} ${e.namespace}/${e.name}${owner}`;
}

async function collect(root: string, token: string, ctx: SyncContext, fetchImpl?: FetchFn) {
  const out: Collected = { rows: [], malformed: 0, oversized: 0, bytes: 0, truncated: undefined };
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let n = 0; ; n++) {
    if (n >= BACKSTAGE_MAX_PAGES) {
      out.truncated = "page cap";
      return out;
    }
    await ctx.rateLimiter.acquire(SERVICE_ID);
    const { page, bytes } = await fetchPage(root, token, cursor, fetchImpl);
    out.bytes += bytes;
    addItems(out, page.items);
    if (out.truncated !== undefined) return out;
    if (page.nextCursor === null) return out;
    if (seen.has(page.nextCursor)) {
      out.truncated = "repeated cursor";
      return out;
    }
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

function result(t0: number, c: Collected, upserted: number, deleted: number): SyncResult {
  return {
    cursor: null,
    itemsUpserted: upserted,
    itemsDeleted: deleted,
    hasMore: false,
    durationMs: Math.round(performance.now() - t0),
    bytesTransferred: c.bytes,
    dropped: { undeclaredType: 0, malformed: c.malformed, oversized: c.oversized },
    ...(c.truncated === undefined ? {} : { truncated: c.truncated }),
  };
}

export function createBackstageSyncable(options: BackstageSyncOptions = {}): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 3_600_000,
    initialSyncDepthDays: 0,
    async sync(ctx: SyncContext): Promise<SyncResult> {
      const t0 = performance.now();
      const baseRaw = (await ctx.getSecret("base_url"))?.trim() ?? "";
      const token = (await ctx.getSecret("token"))?.trim() ?? "";
      if (baseRaw === "" || token === "") {
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      }
      const base = safeBase(baseRaw);
      if (base === null) {
        throw new Error("backstage: base URL must be https (http only to this machine)");
      }
      const c = await collect(base.root, token, ctx, options.fetchImpl);
      c.truncated = holdReason(c);
      if (c.truncated !== undefined) {
        ctx.logger.warn(
          { serviceId: SERVICE_ID, truncated: c.truncated },
          "backstage: run not pruned",
        );
      }
      const now = Date.now();
      const deleted = ctx.writeBatch(() => {
        for (const { entity: e, metadata } of c.rows) {
          ctx.upsertItem({
            service: SERVICE_ID,
            type: BACKSTAGE_ITEM_TYPE,
            externalId: backstageEntityRef(e),
            title: e.name,
            bodyPreview: previewOf(e),
            url: `${base.root}/catalog/${encodeURIComponent(e.namespace)}/${e.kind.toLowerCase()}/${encodeURIComponent(e.name)}`,
            canonicalUrl: null,
            modifiedAt: now,
            authorId: null,
            metadata,
            pinned: false,
            syncedAt: now,
          });
        }
        if (c.truncated !== undefined) return 0;
        const keep = c.rows.map((r) => backstageEntityRef(r.entity));
        return ctx.replaceItemSet(BACKSTAGE_ITEM_TYPE, keep);
      });
      return result(t0, c, c.rows.length, deleted);
    },
  };
}

// Phase 8 S2b: the read-only Statsig connector, gateway-only (no MCP server: gateway syncs call REST
// directly). The Console API (`https://statsigapi.net/console/v1`, header `STATSIG-API-KEY`, version
// `20240601`) lists feature gates, dynamic configs and experiments. Gates and configs become
// `feature_flag` items (`gate:<id>` / `dynamic_config:<id>`, `metadata.kind`), experiments
// `experiment` items. No creator or modifier e-mail is stored.
//
// Pagination is read defensively, its shape being undocumented: from `page=1` with `limit=100`, stop at
// a short page, at a null or absent `pagination.nextPage`, or at the page cap (then that list is not
// pruned). Every page must carry a `data` array; anything else throws before a write, so the previous
// items stand. Each list prunes only its own ids, by `externalIdPrefix` for the two flag kinds.

import {
  RateLimitError,
  retryAfterDateFromHeader,
  type Syncable,
  type SyncContext,
  type SyncResult,
  UnauthenticatedError,
} from "../sync/types.ts";
import { fetchSameOriginOnly } from "./same-origin-fetch.ts";
import { asRecord, stringField } from "./unknown-record.ts";

const SERVICE_ID = "statsig";
const BASE = "https://statsigapi.net/console/v1";
const API_VERSION = "20240601";
export const STATSIG_PAGE_SIZE = 100;
export const STATSIG_MAX_PAGES = 10;
const TIMEOUT_MS = 30_000;

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export type StatsigSyncOptions = { readonly fetchImpl?: FetchFn };

type ListName = "gates" | "dynamic_configs" | "experiments";

type Row = {
  type: "feature_flag" | "experiment";
  externalId: string;
  title: string;
  url: string | null;
  modifiedAt: number;
  metadata: Record<string, unknown>;
};

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

function permalink(v: unknown): string | null {
  if (typeof v !== "string") return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && u.hostname === "console.statsig.com" ? v : null;
  } catch {
    return null;
  }
}

function flagRow(raw: unknown, kind: "gate" | "dynamic_config", now: number): Row | null {
  const r = asRecord(raw);
  const id = r === undefined ? undefined : stringField(r, "id");
  if (r === undefined || id === undefined || id === "") return null;
  const updated = num(r["lastModifiedTime"]);
  return {
    type: "feature_flag",
    externalId: `${kind}:${id}`,
    title: stringField(r, "name") ?? id,
    url: permalink(r["permalink"]),
    modifiedAt: updated ?? num(r["createdTime"]) ?? now,
    metadata: {
      kind,
      id,
      name: stringField(r, "name") ?? id,
      description: stringField(r, "description") ?? null,
      enabled: r["isEnabled"] === true,
      statsig_type: stringField(r, "type") ?? null,
      type_reason: stringField(r, "typeReason") ?? null,
      tags: strings(r["tags"]),
      created_at: num(r["createdTime"]),
      updated_at: updated,
      archived: r["archivedAt"] !== undefined && r["archivedAt"] !== null,
    },
  };
}

function experimentRow(raw: unknown, now: number): Row | null {
  const r = asRecord(raw);
  const id = r === undefined ? undefined : stringField(r, "id");
  if (r === undefined || id === undefined || id === "") return null;
  const updated = num(r["lastModifiedTime"]);
  return {
    type: "experiment",
    externalId: id,
    title: stringField(r, "name") ?? id,
    url: null,
    modifiedAt: updated ?? num(r["createdTime"]) ?? now,
    metadata: {
      id,
      name: stringField(r, "name") ?? id,
      status: stringField(r, "status") ?? null,
      hypothesis: stringField(r, "hypothesis") ?? null,
      tags: strings(r["tags"]),
      created_at: num(r["createdTime"]),
      updated_at: updated,
    },
  };
}

async function fetchPage(key: string, list: ListName, page: number, fetchImpl?: FetchFn) {
  const q = new URLSearchParams({ limit: String(STATSIG_PAGE_SIZE), page: String(page) });
  let res: Response;
  try {
    res = await fetchSameOriginOnly(
      `${BASE}/${list}?${q.toString()}`,
      {
        headers: {
          "STATSIG-API-KEY": key,
          "STATSIG-API-VERSION": API_VERSION,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      fetchImpl,
    );
  } catch {
    throw new Error("statsig: request failed");
  }
  if (res.status === 401 || res.status === 403) {
    throw new UnauthenticatedError(`statsig: ${String(res.status)}`);
  }
  if (res.status === 429) {
    throw new RateLimitError(
      retryAfterDateFromHeader(res.headers.get("retry-after"), 60),
      "statsig: rate limited (429)",
    );
  }
  if (!res.ok) throw new Error("statsig: request failed");
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    throw new Error("statsig: response is not a list page");
  }
  const root = asRecord(body);
  const data = root?.["data"];
  if (!Array.isArray(data)) throw new Error("statsig: response is not a list page");
  const pagination = asRecord(root?.["pagination"]);
  const next = pagination?.["nextPage"];
  // With a pagination object, nextPage alone decides (Statsig does not promise full pages); a short
  // page ends the read only when there is no pagination object at all.
  const last =
    pagination === undefined
      ? data.length < STATSIG_PAGE_SIZE
      : next === null || next === undefined || next === "";
  return { data, last, bytes: text.length };
}

async function readList(
  key: string,
  list: ListName,
  fetchImpl: FetchFn | undefined,
  ctx: SyncContext,
) {
  const items: unknown[] = [];
  let bytes = 0;
  for (let page = 1; page <= STATSIG_MAX_PAGES; page += 1) {
    await ctx.rateLimiter.acquire(SERVICE_ID);
    const p = await fetchPage(key, list, page, fetchImpl); // NOSONAR S9382: page by page through the shared Statsig rate limiter
    bytes += p.bytes;
    items.push(...p.data);
    if (p.last) return { items, complete: true, bytes };
  }
  return { items, complete: false, bytes };
}

export function createStatsigSyncable(options: StatsigSyncOptions = {}): Syncable {
  return {
    serviceId: SERVICE_ID,
    defaultIntervalMs: 3_600_000,
    initialSyncDepthDays: 0,
    async sync(ctx: SyncContext): Promise<SyncResult> {
      const t0 = performance.now();
      const key = (await ctx.getSecret("api_key"))?.trim() ?? "";
      if (key === "") {
        return { cursor: null, itemsUpserted: 0, itemsDeleted: 0, hasMore: false, durationMs: 0 };
      }
      const now = Date.now();
      // One failing list (a 404 on experiments for a plan without them) must not stop the others:
      // it reads as incomplete (no rows, no prune). Auth and rate limits still stop the run, and
      // so does every list failing.
      const errors: unknown[] = [];
      const read = async (list: ListName) => {
        try {
          return { ...(await readList(key, list, options.fetchImpl, ctx)), failed: false };
        } catch (e) {
          if (e instanceof UnauthenticatedError || e instanceof RateLimitError) throw e;
          errors.push(e);
          return { items: [] as unknown[], complete: false, bytes: 0, failed: true };
        }
      };
      const gates = await read("gates");
      const configs = await read("dynamic_configs");
      const exps = await read("experiments");
      if (errors.length === 3) throw errors[0];
      const gateRows = gates.items.flatMap((g) => flagRow(g, "gate", now) ?? []);
      const configRows = configs.items.flatMap((c) => flagRow(c, "dynamic_config", now) ?? []);
      const expRows = exps.items.flatMap((e) => experimentRow(e, now) ?? []);
      const rows = [...gateRows, ...configRows, ...expRows];
      const prune: [boolean, Row[], "feature_flag" | "experiment", string | undefined][] = [
        [gates.complete, gateRows, "feature_flag", "gate:"],
        [configs.complete, configRows, "feature_flag", "dynamic_config:"],
        [exps.complete, expRows, "experiment", undefined],
      ];
      const deleted = ctx.writeBatch(() => {
        for (const r of rows) {
          ctx.upsertItem({
            service: SERVICE_ID,
            type: r.type,
            externalId: r.externalId,
            title: r.title,
            bodyPreview: "",
            url: r.url,
            canonicalUrl: null,
            modifiedAt: r.modifiedAt,
            authorId: null,
            metadata: r.metadata,
            pinned: false,
            syncedAt: now,
          });
        }
        let n = 0;
        for (const [complete, list, type, prefix] of prune) {
          if (!complete) continue;
          const ids = list.map((r) => r.externalId);
          n += ctx.replaceItemSet(
            type,
            ids,
            prefix === undefined ? {} : { externalIdPrefix: prefix },
          );
        }
        return n;
      });
      const unread = (
        [
          ["gates", gates],
          ["dynamic_configs", configs],
          ["experiments", exps],
        ] as const
      )
        .filter(([, l]) => l.failed)
        .map(([name]) => name);
      const capped = [gates, configs, exps].some((l) => !l.complete && !l.failed);
      let truncated: string | undefined;
      if (unread.length > 0) truncated = `${unread.join(", ")} unread`;
      else if (capped) truncated = "page cap";
      if (truncated !== undefined) {
        ctx.logger.warn({ serviceId: SERVICE_ID, truncated }, "statsig: run not pruned");
      }
      return {
        cursor: null,
        itemsUpserted: rows.length,
        itemsDeleted: deleted,
        hasMore: false,
        durationMs: Math.round(performance.now() - t0),
        bytesTransferred: gates.bytes + configs.bytes + exps.bytes,
        ...(truncated === undefined ? {} : { truncated }),
      };
    },
  };
}

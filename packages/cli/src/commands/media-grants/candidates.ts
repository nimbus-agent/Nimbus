/** The indexed items a grant request names, found through the general query surface. */

import type { IPCClient } from "../../ipc-client/index.ts";
import { asRecord } from "../../lib/json-object.ts";
import { type AllowRemoteArgs, MAX_GRANT_LIMIT } from "./args.ts";
import { MEDIA_LOOKUP_SERVICES, MEDIA_LOOKUP_TYPES } from "./services.ts";

const DAY_MS = 86_400_000;

export interface CandidateRow {
  readonly itemId: string;
  readonly title: string;
  readonly sizeBytes: number | null;
  readonly modifiedAt: number;
  readonly service: string;
}

/**
 * The first of `keys` present on `r` as a string, in preference order; `undefined` when none is.
 * Preference order matters: `indexPrimaryKey` before `id`, `name` before `title`.
 */
function firstStringField(r: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const k of keys) {
    const v = r[k];
    if (typeof v === "string") return v;
  }
  return undefined;
}

/**
 * `index.queryItems`'s items arrive as `Array<Record<string, unknown>>` (see `commands/query.ts`)
 * -- an indexed item's shape varies by connector/type, so every field is individually guarded
 * rather than cast. `indexPrimaryKey` (added by the gateway's `IndexedItem`) is the id
 * `media.allowRemote`/`media.grants.*` expect; `id` (the item's external id) is a fallback for a
 * row shape that omits it.
 */
function toCandidateRow(raw: unknown): CandidateRow | undefined {
  const r = asRecord(raw);
  const itemId = firstStringField(r, ["indexPrimaryKey", "id"]);
  const title = firstStringField(r, ["name", "title"]);
  const service = firstStringField(r, ["service"]);
  if (itemId === undefined || title === undefined || service === undefined) {
    return undefined;
  }
  const sizeBytes = typeof r["sizeBytes"] === "number" ? r["sizeBytes"] : null;
  const modifiedAt = typeof r["modifiedAt"] === "number" ? r["modifiedAt"] : 0;
  return { itemId, title, sizeBytes, modifiedAt, service };
}

async function fetchCandidatesViaQuery(
  c: IPCClient,
  opts: {
    readonly services?: readonly string[];
    readonly types?: readonly string[];
    readonly sinceMs?: number;
    readonly limit: number;
  },
): Promise<CandidateRow[]> {
  const params: Record<string, unknown> = { limit: opts.limit };
  if (opts.services !== undefined && opts.services.length > 0) {
    params["services"] = opts.services;
  }
  if (opts.types !== undefined && opts.types.length > 0) {
    params["types"] = opts.types;
  }
  if (opts.sinceMs !== undefined) params["sinceMs"] = opts.sinceMs;
  const res = await c.call<unknown>("index.queryItems", params);
  const rawItems = asRecord(res)["items"];
  if (!Array.isArray(rawItems)) return [];
  const rows: CandidateRow[] = [];
  for (const raw of rawItems) {
    const row = toCandidateRow(raw);
    if (row !== undefined) rows.push(row);
  }
  return rows;
}

export interface ResolvedGrantCandidates {
  readonly rows: readonly CandidateRow[];
  /**
   * Explicit item ids the scan could not find. A consent preview must never assert a source it
   * cannot substantiate — an unresolved id is therefore never turned into a `CandidateRow` at all
   * (there is no "unknown" placeholder), so `runAllowRemoteCmd` can refuse outright rather than
   * silently showing (or defaulting) a source for an item it never actually found.
   */
  readonly unresolvedIds: readonly string[];
}

/**
 * Resolves the candidate set for either form of `AllowRemoteArgs`.
 *
 * The explicit form names ids the gateway has no by-id lookup for over IPC, so the ids are
 * matched against a scan scoped to media-bearing services/types (`MEDIA_LOOKUP_SERVICES`/
 * `MEDIA_LOOKUP_TYPES` — never the whole index, which would let ordinary unrelated activity evict
 * the target from the window). An id the scan still does not surface is reported in
 * `unresolvedIds`, never defaulted into a fabricated "local" row.
 */
export async function resolveGrantCandidates(
  c: IPCClient,
  parsed: AllowRemoteArgs,
): Promise<ResolvedGrantCandidates> {
  if (parsed.itemIds.length > 0) {
    const scanned = await fetchCandidatesViaQuery(c, {
      services: MEDIA_LOOKUP_SERVICES,
      types: MEDIA_LOOKUP_TYPES,
      limit: 1000,
    });
    const byId = new Map(scanned.map((r) => [r.itemId, r]));
    const rows: CandidateRow[] = [];
    const unresolvedIds: string[] = [];
    for (const itemId of parsed.itemIds) {
      const found = byId.get(itemId);
      if (found === undefined) {
        unresolvedIds.push(itemId);
      } else {
        rows.push(found);
      }
    }
    return { rows, unresolvedIds };
  }
  // With no `--service` the selector is scoped to media-bearing items too: an item this list does
  // not know (a leftover Google Photos one) would otherwise be previewed as "source local".
  const rows = await fetchCandidatesViaQuery(c, {
    ...(parsed.service === undefined
      ? { services: MEDIA_LOOKUP_SERVICES, types: MEDIA_LOOKUP_TYPES }
      : { services: [parsed.service] }),
    ...(parsed.sinceDays === undefined ? {} : { sinceMs: Date.now() - parsed.sinceDays * DAY_MS }),
    limit: parsed.limit ?? MAX_GRANT_LIMIT,
  });
  return { rows, unresolvedIds: [] };
}

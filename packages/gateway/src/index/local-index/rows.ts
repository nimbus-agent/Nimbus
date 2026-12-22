/** An `item` row as the item, or ranked item, a caller is handed. */
import type { NimbusItem } from "@nimbus-dev/sdk";
// Aliased to this file's name: `ItemRow` is the same `item` row shape hybrid search selects.
import type { HybridIndexedItem as ItemRow } from "../../search/hybrid-types.ts";
import type { RankedIndexItem } from "../ranked-item.ts";

function applyItemMetadataColumn(item: NimbusItem, metadata: string): void {
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }
    const rec = parsed as Record<string, unknown>;
    item.rawMeta = { ...rec };
    const mt = rec["mime_type"];
    if (typeof mt === "string") {
      item.mimeType = mt;
    }
    const sb = rec["size_bytes"];
    if (typeof sb === "number" && Number.isFinite(sb)) {
      item.sizeBytes = sb;
    }
    const pid = rec["parent_id"];
    if (typeof pid === "string") {
      item.parentId = pid;
    }
    const ca = rec["created_at"];
    if (typeof ca === "number" && Number.isFinite(ca)) {
      item.createdAt = ca;
    }
    delete item.rawMeta["mime_type"];
    delete item.rawMeta["size_bytes"];
    delete item.rawMeta["parent_id"];
    delete item.rawMeta["created_at"];
    delete item.rawMeta["legacy_raw_meta"];
    if (Object.keys(item.rawMeta).length === 0) {
      delete item.rawMeta;
    }
  } catch {
    /* leave rawMeta unset */
  }
}

export function rowToItem(row: ItemRow): NimbusItem {
  const item: NimbusItem = {
    id: String(row.external_id),
    service: String(row.service),
    itemType: String(row.type),
    name: String(row.title),
  };
  item.modifiedAt = Number(row.modified_at);
  if (row.url != null && row.url !== "") {
    item.url = String(row.url);
  }
  if (row.metadata != null && row.metadata !== "") {
    applyItemMetadataColumn(item, String(row.metadata));
  }
  return item;
}

export type ScoreComponents = {
  matchScore: number;
  recencyComponent: number;
  servicePriorityComponent: number;
  scoringFormula: "hybrid_rrf" | "fts_rank";
};

export function rowToRankedItem(
  row: ItemRow,
  score: number,
  duplicates?: readonly string[],
  components?: ScoreComponents,
): RankedIndexItem {
  const base = rowToItem(row);
  const canon = row.canonical_url;
  const trimmed = canon != null && canon !== "" ? canon.trim() : "";
  const item: RankedIndexItem = {
    ...base,
    score,
    indexPrimaryKey: row.id,
    indexedType: String(row.type),
    ...(trimmed === "" ? {} : { canonicalUrl: trimmed }),
    ...(duplicates !== undefined && duplicates.length > 0 ? { duplicates } : {}),
    ...components,
  };
  return item;
}

export function dedupeRankedByCanonicalUrl(
  scored: Array<{ row: ItemRow; score: number; components?: ScoreComponents }>,
): RankedIndexItem[] {
  const out: RankedIndexItem[] = [];
  const canonicalToOutIdx = new Map<string, number>();
  for (const { row, score, components } of scored) {
    const canon = row.canonical_url;
    if (canon === null || canon === undefined || canon.trim() === "") {
      out.push(rowToRankedItem(row, score, undefined, components));
      continue;
    }
    const c = canon.trim();
    const idx = canonicalToOutIdx.get(c);
    if (idx === undefined) {
      canonicalToOutIdx.set(c, out.length);
      out.push(rowToRankedItem(row, score, undefined, components));
      continue;
    }
    const prev = out[idx];
    if (prev === undefined) {
      out.push(rowToRankedItem(row, score, undefined, components));
      continue;
    }
    const dups = [...(prev.duplicates ?? []), row.service];
    out[idx] = { ...prev, duplicates: dups };
  }
  return out;
}

export function stripRankedToNimbus(r: RankedIndexItem): NimbusItem {
  const {
    score: _sc,
    indexPrimaryKey: _pk,
    indexedType: _it,
    duplicates: _dup,
    canonicalUrl: _cu,
    semanticSnippet: _ss,
    bm25Rank: _br,
    vectorRank: _vr,
    ...rest
  } = r;
  return rest;
}

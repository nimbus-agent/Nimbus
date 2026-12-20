/**
 * The deps-watch marker store (Phase 12 slice 8, ruling W1): the ONE writer of `deps_watch_marker` (V117), through
 * `dbRun` (I14). The pass (`deps-watch.ts`) reads markers by item id, asks whether the table is empty (the first run,
 * W6) and upserts one marker per evaluated PR; the item-store delete paths delete a marker with its item; the morning
 * briefing reads the alerted markers of PRs still open ({@link listAlertedOpenDepsPrs}).
 *
 * `summary_json` is read back defensively: anything that does not parse into {@link DepsWatchSummary} reads as null.
 */
import type { Database } from "bun:sqlite";

import { dbRun } from "../../db/write.ts";
import { codeUnitCompare } from "../../util/code-unit-compare.ts";
import type { DepsRiskFactorId } from "./deps-types.ts";

/** The most `summary_json` may hold (W1), in UTF-8 bytes. */
export const DEPS_WATCH_SUMMARY_MAX_BYTES = 4096;
/** Packages kept in a summary (W1): the highest-scoring bump's first, then up to 4 others. */
export const DEPS_WATCH_SUMMARY_PACKAGES = 5;

const CHUNK = 400;
const FACTOR_IDS: ReadonlySet<string> = new Set<DepsRiskFactorId>([
  "jump",
  "imports",
  "incidents",
  "reverts",
  "ci",
  "upstream",
]);

/** One stored factor: a known factor of the highest-scoring bump; `evidence` is slice 7's fixed builder text. */
export interface DepsWatchSummaryFactor {
  readonly id: DepsRiskFactorId;
  readonly value: number | null;
  readonly evidence: string;
}

/** What the briefing renders without scoring again (W1). Package names are raw: the renderer hardens them. */
export interface DepsWatchSummary {
  readonly packages: readonly string[];
  readonly factors: readonly DepsWatchSummaryFactor[];
}

export interface DepsWatchMarker {
  readonly itemId: string;
  readonly toKey: string;
  readonly evaluatedAtMs: number;
  /** Null when the PR's score was unknown (never alerts). */
  readonly score: number | null;
  readonly alerted: boolean;
  readonly firstRun: boolean;
  /** Alerted markers only. */
  readonly summary: DepsWatchSummary | null;
}

/** An alerted marker of a PR still open, with the PR's display fields (raw: the briefing hardens them). */
export interface DepsWatchAlertedPr {
  readonly itemId: string;
  readonly score: number;
  readonly evaluatedAtMs: number;
  readonly firstRun: boolean;
  readonly summary: DepsWatchSummary | null;
  /** `owner/name`, or "" when the PR row carries none. */
  readonly repo: string;
  /** 0 when the PR row carries none. */
  readonly number: number;
  readonly title: string;
  readonly url: string | null;
}

type MarkerRow = {
  item_id: string;
  to_key: string;
  evaluated_at_ms: number;
  score: number | null;
  alerted: number;
  first_run: number;
  summary_json: string | null;
};

function readFactor(v: unknown): DepsWatchSummaryFactor | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const f = v as Record<string, unknown>;
  const id = f["id"];
  const value = f["value"];
  const evidence = f["evidence"];
  if (typeof id !== "string" || !FACTOR_IDS.has(id) || typeof evidence !== "string") return null;
  if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) return null;
  return { id: id as DepsRiskFactorId, value, evidence };
}

/** `summary_json` → {@link DepsWatchSummary}, or null when it is absent or does not read whole. */
export function parseDepsWatchSummary(raw: string | null): DepsWatchSummary | null {
  if (raw === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const packages = o["packages"];
  const factors = o["factors"];
  if (!Array.isArray(packages) || !Array.isArray(factors)) return null;
  if (!packages.every((p): p is string => typeof p === "string")) return null;
  const read = factors.map(readFactor);
  if (read.some((f) => f === null)) return null;
  return { packages, factors: read as DepsWatchSummaryFactor[] };
}

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

/**
 * The summary as stored: at most {@link DEPS_WATCH_SUMMARY_MAX_BYTES}. Factor evidence is fixed text, so only package
 * names (up to 214 characters each, any script) can push it over; packages are dropped from the end until it fits.
 */
export function serializeDepsWatchSummary(s: DepsWatchSummary): string {
  let packages = s.packages.slice(0, DEPS_WATCH_SUMMARY_PACKAGES);
  for (;;) {
    const json = JSON.stringify({ packages, factors: s.factors });
    if (utf8Bytes(json) <= DEPS_WATCH_SUMMARY_MAX_BYTES || packages.length === 0) return json;
    packages = packages.slice(0, -1);
  }
}

const toMarker = (r: MarkerRow): DepsWatchMarker => ({
  itemId: r.item_id,
  toKey: r.to_key,
  evaluatedAtMs: r.evaluated_at_ms,
  score: r.score,
  alerted: r.alerted === 1,
  firstRun: r.first_run === 1,
  summary: parseDepsWatchSummary(r.summary_json),
});

/** The markers of the given items, keyed by item id (items with none are absent). */
export function readDepsWatchMarkers(
  db: Database,
  itemIds: readonly string[],
): Map<string, DepsWatchMarker> {
  const out = new Map<string, DepsWatchMarker>();
  for (let i = 0; i < itemIds.length; i += CHUNK) {
    const chunk = itemIds.slice(i, i + CHUNK);
    const rows = db
      .query(
        `SELECT item_id, to_key, evaluated_at_ms, score, alerted, first_run, summary_json FROM deps_watch_marker
          WHERE item_id IN (${chunk.map(() => "?").join(",")})`,
      )
      .all(...chunk) as MarkerRow[];
    for (const r of rows) out.set(r.item_id, toMarker(r));
  }
  return out;
}

/** Whether no marker exists at all: the pass that finds it so (and has PRs to evaluate) is the first run (W6). */
export function depsWatchMarkersEmpty(db: Database): boolean {
  return db.query("SELECT 1 FROM deps_watch_marker LIMIT 1").get() === null;
}

/** A marker as the pass writes it; the summary is serialized here, and only for an alerted marker. */
export interface DepsWatchMarkerWrite {
  readonly itemId: string;
  readonly toKey: string;
  readonly evaluatedAtMs: number;
  readonly score: number | null;
  readonly alerted: boolean;
  readonly firstRun: boolean;
  readonly summary: DepsWatchSummary | null;
}

/** Insert or replace one marker. */
export function upsertDepsWatchMarker(db: Database, m: DepsWatchMarkerWrite): void {
  const summary = m.alerted && m.summary !== null ? serializeDepsWatchSummary(m.summary) : null;
  dbRun(
    db,
    `INSERT INTO deps_watch_marker (item_id, to_key, evaluated_at_ms, score, alerted, first_run, summary_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(item_id) DO UPDATE SET to_key = excluded.to_key, evaluated_at_ms = excluded.evaluated_at_ms,
       score = excluded.score, alerted = excluded.alerted, first_run = excluded.first_run,
       summary_json = excluded.summary_json`,
    [m.itemId, m.toKey, m.evaluatedAtMs, m.score, m.alerted ? 1 : 0, m.firstRun ? 1 : 0, summary],
  );
}

/** Upsert a batch of markers in one transaction (a savepoint inside an outer one). */
export function upsertDepsWatchMarkers(
  db: Database,
  markers: readonly DepsWatchMarkerWrite[],
): void {
  if (markers.length === 0) return;
  db.transaction(() => {
    for (const m of markers) upsertDepsWatchMarker(db, m);
  })();
}

/** Delete the markers of the given items (the item-store's per-item delete path). */
export function deleteDepsWatchMarkersForItems(db: Database, itemIds: readonly string[]): void {
  for (let i = 0; i < itemIds.length; i += CHUNK) {
    const chunk = itemIds.slice(i, i + CHUNK);
    dbRun(
      db,
      `DELETE FROM deps_watch_marker WHERE item_id IN (${chunk.map(() => "?").join(",")})`,
      chunk,
    );
  }
}

/** Delete the markers of every item of a service (an owner erasure); call before the items go. */
export function deleteDepsWatchMarkersForService(db: Database, service: string): void {
  dbRun(
    db,
    "DELETE FROM deps_watch_marker WHERE item_id IN (SELECT id FROM item WHERE service = ?)",
    [service],
  );
}

/** `score IS NOT NULL` is in the query. */
type AlertedRow = Omit<MarkerRow, "score"> & {
  score: number;
  title: string;
  url: string | null;
  repo: unknown;
  number: unknown;
};

// lane-census: scope=pr service=github
const ALERTED_OPEN_SQL = `SELECT m.item_id, m.to_key, m.evaluated_at_ms, m.score, m.alerted, m.first_run,
    m.summary_json, item.title, item.url,
    json_extract(item.metadata, '$.repo') AS repo, json_extract(item.metadata, '$.number') AS number
  FROM deps_watch_marker m JOIN item ON item.id = m.item_id
  WHERE m.alerted = 1 AND m.score IS NOT NULL AND m.evaluated_at_ms > ?
    AND item.service = 'github' AND item.type = 'pr' AND json_valid(item.metadata)
    AND json_extract(item.metadata, '$.state') = 'open'`;

const posInt = (v: unknown): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : 0;

/** Highest score first; ties by repo, number, item id (code-unit order), as the briefing lists them (W6). */
export function compareAlertedDepsPrs(a: DepsWatchAlertedPr, b: DepsWatchAlertedPr): number {
  return (
    b.score - a.score ||
    codeUnitCompare(a.repo, b.repo) ||
    a.number - b.number ||
    codeUnitCompare(a.itemId, b.itemId)
  );
}

/**
 * The alerted markers of PRs still open, evaluated after `cutoffMs` (every one when it is null), in
 * {@link compareAlertedDepsPrs} order. A PR closed or merged since its evaluation, or deleted, is not listed.
 */
export function listAlertedOpenDepsPrs(
  db: Database,
  cutoffMs: number | null,
): DepsWatchAlertedPr[] {
  const rows = db.query(ALERTED_OPEN_SQL).all(cutoffMs ?? Number.MIN_SAFE_INTEGER) as AlertedRow[];
  return rows
    .map(
      (r): DepsWatchAlertedPr => ({
        itemId: r.item_id,
        score: r.score,
        evaluatedAtMs: r.evaluated_at_ms,
        firstRun: r.first_run === 1,
        summary: parseDepsWatchSummary(r.summary_json),
        repo: typeof r.repo === "string" ? r.repo : "",
        number: posInt(r.number),
        title: r.title,
        url: r.url,
      }),
    )
    .sort(compareAlertedDepsPrs);
}

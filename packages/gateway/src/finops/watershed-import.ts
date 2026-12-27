// Phase 8 S5a-3: `nimbus cost carbon import <dir>` — the owner's unzipped Watershed comprehensive footprint export,
// imported as month-grain carbon lines (owner ruling 2026-12-01: read existing exports only). Local files only: no
// Watershed call, no credential (D48: pure, no network).
//
// The directory is read without recursion. A `.zip` is refused ("unzip the export first": an extractor is its own
// trust surface) and so is any `.parquet` (CSV only). The footprint file and the `cloud_usage_and_spend` file are
// found by their HEADERS, not their names (the names are unverified): exactly one of each, or the import is refused.
// Each is read through the FOCUS import's one-handle capped read, strict UTF-8, and a linked file is refused.
//
// The import id is `watershed:<16 hex>` of SHA-256(basis NUL footprint NUL cloud), so the same export with the other
// basis is a new import. An id the ledger holds whose lines are still stored is `unchanged` (nothing written). Lines
// are written only through the store's `replaceCostLines` and the ledger through `recordCostImport`, in ONE
// transaction (D24, `cost-line-confined` allowlist): per month the files hold, every provider present is replaced, and
// a provider the store holds for that month but the files do not is cleared. A refused file pair writes nothing.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { extname, join } from "node:path";
import { dbTransaction } from "../db/write.ts";

import { codeUnitCompare } from "../util/code-unit-compare.ts";
import { COST_IMPORT_MAX_BYTES, CostImportError, readCapped } from "./cost-import.ts";
import {
  deleteCostImport,
  isCostImportAccepted,
  readCostLinesForAccountMonth,
  readProvidersForAccountMonth,
  recordCostImport,
  replaceCostLines,
} from "./cost-line-store.ts";
import { parseCsv } from "./focus-csv.ts";
import {
  isCloudHeader,
  isFootprintHeader,
  parseWatershedExport,
  WATERSHED_SCOPE,
  WATERSHED_SOURCE,
  type WatershedBasis,
  type WatershedCounts,
  WatershedExportError,
} from "./watershed-export.ts";

export const WATERSHED_IMPORT_ID_RE = /^watershed:[0-9a-f]{16}$/;
const ROLLBACK = Symbol("dry-run rollback");

export class WatershedImportError extends Error {}

export interface WatershedImportOptions {
  readonly basis: WatershedBasis;
  readonly dryRun?: boolean;
  readonly now?: number;
  /** Test seam: the per-file size cap. */
  readonly maxBytes?: number;
}

export interface WatershedImportReport {
  readonly importId: string;
  readonly status: "imported" | "unchanged" | "dry_run";
  readonly basis: WatershedBasis;
  readonly months: readonly string[];
  /** Carbon lines written (or that a dry run would write). */
  readonly lines: number;
  readonly counts: WatershedCounts;
}

function decode(bytes: Buffer, what: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new WatershedImportError(`the ${what} file is not valid UTF-8`);
  }
}

const HEADER_PROBE_BYTES = 64 * 1024;

/** The first line of a file, from at most its first 64 KiB, decoded leniently (only to classify it). */
function firstLineOf(path: string): string {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(HEADER_PROBE_BYTES);
    const n = readSync(fd, buf, 0, HEADER_PROBE_BYTES, 0);
    return new TextDecoder("utf-8").decode(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}

/** A matched file, read whole through the capped read and decoded as strict UTF-8. */
function readMatched(path: string, name: string, maxBytes: number): Found {
  let bytes: Buffer;
  try {
    bytes = readCapped(path, maxBytes);
  } catch (e) {
    throw new WatershedImportError(
      e instanceof CostImportError ? `${name}: ${e.message}` : `${name} could not be read`,
    );
  }
  return { path, bytes, text: decode(bytes, name) };
}

function headerOf(text: string): string[] {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? "";
  return (parseCsv(firstLine)[0] ?? []).map((h) => h.trim());
}

type Found = { path: string; bytes: Buffer; text: string };

/** The footprint and cloud files of an unzipped export, found by header; anything ambiguous refuses. */
function findFiles(dir: string, maxBytes: number): { footprint: Found; cloud: Found } {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(dir);
  } catch {
    throw new WatershedImportError(
      "the export directory could not be read; give the unzipped export's directory",
    );
  }
  if (extname(dir).toLowerCase() === ".zip") {
    throw new WatershedImportError("unzip the export first, then give its directory");
  }
  if (!st.isDirectory())
    throw new WatershedImportError("give the unzipped export's directory, not a file");
  const names = readdirSync(dir).sort(codeUnitCompare);
  if (names.some((n) => extname(n).toLowerCase() === ".parquet")) {
    throw new WatershedImportError(
      "the export holds .parquet files; export it as CSV (only CSV is read)",
    );
  }
  const footprints: string[] = [];
  const clouds: string[] = [];
  for (const n of names.filter((x) => extname(x).toLowerCase() === ".csv")) {
    const path = join(dir, n);
    if (!lstatSync(path).isFile()) {
      throw new WatershedImportError(`${n} is not a plain file (a link or a directory is refused)`);
    }
    // Classified by a bounded read of its first line, so an unrelated large or non-UTF-8 CSV beside the export
    // never blocks it; only the two matched files are read in full (cap and strict UTF-8 below).
    const header = headerOf(firstLineOf(path));
    const fp = isFootprintHeader(header);
    const cl = isCloudHeader(header);
    if (fp && cl)
      throw new WatershedImportError(`${n} looks like both a footprint and a cloud activity file`);
    if (fp) footprints.push(n);
    if (cl) clouds.push(n);
  }
  const one = (list: string[], what: string): Found => {
    const n = list[0];
    if (list.length !== 1 || n === undefined) {
      throw new WatershedImportError(
        list.length === 0
          ? `no ${what} file in the export (found by its header)`
          : `${String(list.length)} ${what} files in the export; keep one`,
      );
    }
    return readMatched(join(dir, n), n, maxBytes);
  };
  return { footprint: one(footprints, "footprint"), cloud: one(clouds, "cloud_usage_and_spend") };
}

function importIdOf(basis: WatershedBasis, footprint: Buffer, cloud: Buffer): string {
  const h = createHash("sha256")
    .update(basis)
    .update("\0")
    .update(footprint)
    .update("\0")
    .update(cloud);
  return `watershed:${h.digest("hex").slice(0, 16)}`;
}

/**
 * Whether the store holds exactly what this import would write: for every month it holds, the same providers, each
 * with as many lines, all carrying this import id. A later import that replaced part of it, a removal, or a
 * retention prune makes the import apply again rather than read as unchanged.
 */
function heldWhole(
  db: Database,
  parsed: ReturnType<typeof parseWatershedExport>,
  importId: string,
): boolean {
  for (const month of parsed.months) {
    const present = parsed.byMonth.get(month) ?? new Map();
    const stored = readProvidersForAccountMonth(db, WATERSHED_SOURCE, {
      billingAccountId: WATERSHED_SCOPE,
      month,
    });
    if (stored.length !== present.size || stored.some((p) => !present.has(p))) return false;
    for (const [provider, lines] of present) {
      const held = readCostLinesForAccountMonth(db, WATERSHED_SOURCE, {
        provider,
        billingAccountId: WATERSHED_SCOPE,
        month,
      });
      if (held.length !== lines.length || held.some((l) => l.importId !== importId)) return false;
    }
  }
  return true;
}

/** Writes every month the files hold, clearing a provider the store holds that the files no longer do. */
function writeMonths(db: Database, parsed: ReturnType<typeof parseWatershedExport>): number {
  let lines = 0;
  for (const month of parsed.months) {
    const present = parsed.byMonth.get(month) ?? new Map();
    const stored = readProvidersForAccountMonth(db, WATERSHED_SOURCE, {
      billingAccountId: WATERSHED_SCOPE,
      month,
    });
    const providers = [...new Set([...present.keys(), ...stored])].sort(codeUnitCompare);
    for (const provider of providers) {
      const list = present.get(provider) ?? [];
      // `[<month>-01]`, never `[]`: replaceCostLines deletes nothing with an empty day list.
      replaceCostLines(
        db,
        {
          source: WATERSHED_SOURCE,
          provider,
          billingAccountId: WATERSHED_SCOPE,
          billingPeriod: month,
        },
        [`${month}-01`],
        list,
      );
      lines += list.length;
    }
  }
  return lines;
}

export function importWatershedExport(
  db: Database,
  dir: string,
  opts: WatershedImportOptions,
): WatershedImportReport {
  const { footprint, cloud } = findFiles(dir, opts.maxBytes ?? COST_IMPORT_MAX_BYTES);
  const importId = importIdOf(opts.basis, footprint.bytes, cloud.bytes);
  let parsed: ReturnType<typeof parseWatershedExport>;
  try {
    parsed = parseWatershedExport(footprint.text, cloud.text, opts.basis, importId);
  } catch (e) {
    if (e instanceof WatershedExportError) throw new WatershedImportError(e.message);
    throw e;
  }
  const report = (
    status: WatershedImportReport["status"],
    lines: number,
  ): WatershedImportReport => ({
    importId,
    status,
    basis: opts.basis,
    months: parsed.months,
    lines,
    counts: parsed.counts,
  });
  if (isCostImportAccepted(db, importId) && heldWhole(db, parsed, importId)) {
    return report("unchanged", 0);
  }
  let lines = 0;
  try {
    dbTransaction(db, () => {
      lines = writeMonths(db, parsed);
      recordCostImport(db, {
        importId,
        source: WATERSHED_SOURCE,
        provider: [
          ...new Set(parsed.months.flatMap((m) => [...(parsed.byMonth.get(m)?.keys() ?? [])])),
        ]
          .sort(codeUnitCompare)
          .join(",")
          .slice(0, 256),
        fileSha256: createHash("sha256").update(footprint.bytes).update(cloud.bytes).digest("hex"),
        importedAtMs: opts.now ?? Date.now(),
      });
      if (opts.dryRun === true) throw ROLLBACK;
    });
  } catch (e) {
    if (e !== ROLLBACK) throw e;
    return report("dry_run", lines);
  }
  return report("imported", lines);
}

/** `nimbus cost carbon import --remove <importId>`: delete one Watershed import's lines and its ledger row. */
export function removeWatershedImport(
  db: Database,
  importId: string,
): { importId: string; removed: number } {
  if (!WATERSHED_IMPORT_ID_RE.test(importId)) {
    throw new WatershedImportError(
      `not a Watershed import id (watershed:<16 hex>): ${importId.slice(0, 64)}`,
    );
  }
  return { importId, removed: deleteCostImport(db, importId) };
}

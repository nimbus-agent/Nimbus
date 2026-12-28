/** Extractors for the briefs that report entries with their own totals: glossary, decisions, ownership. */

import { asRecord } from "../../util/json-object.ts";
import type { FleetDigestExtractor } from "../fleet-digest-types.ts";
import { numbers, summary } from "./shapes.ts";

function stringsAt(v: unknown, field: string): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const e of v) {
    const o = asRecord(e);
    const s = o?.[field];
    if (typeof s !== "string") return undefined;
    out.push(s);
  }
  return out;
}

export const glossary: FleetDigestExtractor = (f) => {
  const o = asRecord(f);
  if (o?.["kind"] !== "glossary") return undefined;
  const terms = stringsAt(o["entries"], "term");
  const stats = asRecord(o["stats"]);
  if (terms === undefined || stats === undefined) return undefined;
  const n = numbers(stats, ["total", "pending", "vetoed", "manual"]);
  if (n === undefined) return undefined;
  return summary(terms, { ...n, entries_listed: terms.length });
};

export const decisions: FleetDigestExtractor = (f) => {
  const o = asRecord(f);
  if (o?.["kind"] !== "decisions") return undefined;
  const ids = stringsAt(o["entries"], "id");
  const stats = asRecord(o["stats"]);
  if (ids === undefined || stats === undefined) return undefined;
  const n = numbers(stats, ["total", "pending", "extracted", "vetoed", "truncatedSources"]);
  if (n === undefined) return undefined;
  return summary(ids, {
    total: n.total,
    pending: n.pending,
    extracted: n.extracted,
    vetoed: n.vetoed,
    truncated_sources: n.truncatedSources,
    entries_listed: ids.length,
  });
};

export const ownership: FleetDigestExtractor = (f) => {
  const o = asRecord(f);
  if (o?.["kind"] !== "ownership") return undefined;
  const coverage = asRecord(o["coverage"]);
  if (coverage === undefined) return undefined;
  const n = numbers(coverage, [
    "rootsTotal",
    "rootsCovered",
    "filesCovered",
    "filesExcluded",
    "servicesBound",
    "ownersEmitted",
    "entitiesReaped",
  ]);
  if (n === undefined) return undefined;
  // `target` is legitimately NULL in coverage mode — an empty key set, not a failure. But `rec()`
  // also returns undefined for a string, a number and an array, and those are genuine shape
  // failures. Test for `null` EXPLICITLY so the two are not conflated: silently reporting a
  // corrupted target as "no owners" would be this extractor telling a comfortable lie, when the
  // file's whole doctrine is to disclose an unreadable brief as not summarizable.
  const rawTarget = o["target"];
  let owners: string[];
  if (rawTarget === null) {
    owners = [];
  } else {
    const target = asRecord(rawTarget);
    const got = target === undefined ? undefined : stringsAt(target["owners"], "externalId");
    if (got === undefined) return undefined;
    owners = got;
  }
  return summary(owners, {
    roots_total: n.rootsTotal,
    roots_covered: n.rootsCovered,
    files_covered: n.filesCovered,
    files_excluded: n.filesExcluded,
    services_bound: n.servicesBound,
    owners_emitted: n.ownersEmitted,
    entities_reaped: n.entitiesReaped,
  });
};

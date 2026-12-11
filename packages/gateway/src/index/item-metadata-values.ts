import type { Database } from "bun:sqlite";

import { webOriginUrlLikePattern } from "./like-pattern.ts";

// Moved out of `item-store.ts` (V113, size cap), unchanged.

/**
 * Distinct non-empty values of one `metadata` key across a service's indexed items.
 *
 * Generalises two byte-identical queries — GitHub's `$.repo` and GitLab's `$.project` — that
 * existed as separate module-private helpers. One capability serves both, and a third connector
 * wanting the same shape needs no new member.
 *
 * `metadataKey` is interpolated into a JSON path, so it is restricted to a conservative identifier
 * charset. It is never caller-supplied at runtime — every call site passes a literal — but the
 * guard is here rather than in a comment, because a JSON path is the one place in this file where
 * a bound parameter cannot do the job.
 */
export function listDistinctMetadataValues(
  db: Database,
  service: string,
  metadataKey: string,
): string[] {
  // `\w` is ASCII-only in JavaScript — it never becomes Unicode-aware, not even under `/u` — so
  // it is exactly `[A-Za-z0-9_]` here and the guard is no wider than it reads.
  if (!/^[A-Za-z_]\w*$/.test(metadataKey)) {
    throw new Error(`unsafe metadata key ${JSON.stringify(metadataKey)}`);
  }
  const path = `$.${metadataKey}`;
  const rows = db
    .query<{ v: string | null }, [string, string, string, string]>(
      `SELECT DISTINCT json_extract(metadata, ?) AS v
       FROM item
       WHERE service = ?
         AND json_extract(metadata, ?) IS NOT NULL
         AND length(trim(json_extract(metadata, ?))) > 0`,
    )
    .all(path, service, path, path);
  const out: string[] = [];
  for (const r of rows) {
    const v = r.v?.trim() ?? "";
    if (v !== "") {
      out.push(v);
    }
  }
  return out;
}

/**
 * `listDistinctMetadataValues`, restricted to rows whose `url` is on `webOrigin`. A row with a NULL
 * `url` never matches (fail closed): this feeds loops that turn indexed rows into outbound
 * requests, and a row that cannot prove which instance it came from must not produce one.
 */
export function listDistinctMetadataValuesForOrigin(
  db: Database,
  service: string,
  metadataKey: string,
  webOrigin: string,
): string[] {
  if (!/^[A-Za-z_]\w*$/.test(metadataKey)) {
    throw new Error(`unsafe metadata key ${JSON.stringify(metadataKey)}`);
  }
  const path = `$.${metadataKey}`;
  const rows = db
    .query<{ v: string | null }, [string, string, string, string, string]>(
      String.raw`SELECT DISTINCT json_extract(metadata, ?) AS v
       FROM item
       WHERE service = ?
         AND url LIKE ? ESCAPE '\'
         AND json_extract(metadata, ?) IS NOT NULL
         AND length(trim(json_extract(metadata, ?))) > 0`,
    )
    .all(path, service, webOriginUrlLikePattern(webOrigin), path, path);
  const out: string[] = [];
  for (const r of rows) {
    const v = r.v?.trim() ?? "";
    if (v !== "") {
      out.push(v);
    }
  }
  return out;
}

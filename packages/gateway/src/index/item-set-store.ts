import type { Database } from "bun:sqlite";

import { dbTransaction } from "../db/write.ts";
import { deleteItemByPrimaryKey } from "./item-store.ts";

/**
 * The (service -> item types) a syncable may sweep with `replaceItemSet`. A service with no entry
 * cannot call it, and a listed service cannot name a type outside its list, so the capability can
 * never be pointed at (for example) `outlook` `email` rows. Phase 10 MB3 adds the on-call type here.
 */
export const REPLACE_ITEM_SET_TYPES: Readonly<Record<string, readonly string[]>> = {
  google_calendar: ["event"],
  outlook: ["event"],
  // Phase 10 MB3: on-call shift snapshots (PagerDuty /oncalls; JSM Operations inside the jira sync).
  pagerduty: ["oncall_shift"],
  jira: ["oncall_shift"],
  // Phase 10 FO2: the drained active-recommendation set is the whole set (no time window).
  vantage: ["cost_recommendation"],
  // Phase 10 PM2: the complete Linear project listing is the whole set (archived included).
  linear: ["project"],
  // Phase 8 S1c: a complete Backstage catalog read is the whole entity set.
  backstage: ["catalog_entity"],
  // Phase 8 S2b: a project's segments and experiments, pruned per project only after a complete read.
  launchdarkly: ["segment", "experiment"],
  flagsmith: ["environment", "segment"],
  statsig: ["feature_flag", "experiment"],
  // Phase 12 slice 3: a repository's findings, replaced per repository after its scan's report was read.
  trivy: ["finding"],
  // Azure DevOps tickets, pull requests, votes and builds, removed only when a complete project list no longer holds their project (`ado_project_id`).
  azure_devops: ["issue", "pr", "reviewer_state", "ci_run"],
  // Phase 12: AWS Security Hub's open findings, swept per Region (`read_region`) after that Region was read.
  securityhub: ["finding"],
  // Phase 12 Wave 2: a complete listing of the cluster's Deployments is the whole set.
  kubernetes: ["k8s_workload"],
  // Phase 12 slice 6: code imports, replaced per root (`imp:<rootKey>:` prefix) only after a complete walk.
  // Code symbols: a read file's own rows, and per root (`sym:<rootKey>:`) only after a complete walk.
  filesystem: ["code_import", "code_symbol"],
  // B86: open issues and hotspots, removed per project only after a complete read of what is open.
  sonarqube: ["code_issue", "security_hotspot"],
};

/** A bug guard far above any run's keep set (Google: 20 calendars x 10 pages x 250 events). */
export const REPLACE_ITEM_SET_MAX_KEEP = 20_000;

/** One metadata key and the string values it is compared with. */
export type ReplaceItemSetMetadataMatch = {
  readonly key: string;
  readonly values: readonly string[];
};

export type ReplaceItemSetOptions = {
  /**
   * A row is a candidate only when its metadata `end_ms` is a finite number below this. A row with
   * no `end_ms` (or a non-number one) is never a candidate under it.
   */
  readonly endBeforeMs?: number;
  /** A row is a candidate only when its `external_id` starts with this (a JS `startsWith`, never `LIKE`). */
  readonly externalIdPrefix?: string;
  /**
   * A row is a candidate only when its metadata `key` is a string that `values` lists. Of a list of
   * matches every one must hold; an empty list is refused.
   */
  readonly metadataIn?: ReplaceItemSetMetadataMatch | readonly ReplaceItemSetMetadataMatch[];
  /**
   * A row is a candidate only when its metadata `key` is not a string that `values` lists (an absent
   * or non-string value counts as unlisted). A row whose metadata does not parse is never a candidate.
   * With `presentOnly`, a row whose value is absent, not a string or empty is not a candidate either.
   */
  readonly metadataNotIn?: ReplaceItemSetMetadataMatch & { readonly presentOnly?: boolean };
};

type CandidateRow = { id: string; external_id: string; metadata: string | null };

function metadataOf(metadata: string | null): Record<string, unknown> | undefined {
  if (metadata === null) return undefined;
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function endMsOf(meta: Record<string, unknown> | undefined): number | undefined {
  // lane-census: scope=event service=google_calendar,outlook
  const end = meta?.["end_ms"];
  return typeof end === "number" && Number.isFinite(end) ? end : undefined;
}

/** A `ReplaceItemSetMetadataMatch` with its values as a set: one lookup per row, not one scan. */
type MetadataSet = { readonly key: string; readonly values: ReadonlySet<string> };

type Narrowing = Pick<ReplaceItemSetOptions, "endBeforeMs" | "externalIdPrefix"> & {
  readonly metadataIn: readonly MetadataSet[];
  readonly metadataNotIn: (MetadataSet & { readonly presentOnly: boolean }) | undefined;
};

function matchList(
  match: ReplaceItemSetOptions["metadataIn"],
): readonly ReplaceItemSetMetadataMatch[] {
  if (match === undefined) return [];
  return "key" in match ? [match] : match;
}

function metadataSet(match: ReplaceItemSetMetadataMatch): MetadataSet {
  return { key: match.key, values: new Set(match.values) };
}

/** `meta[key]` when it is a string. */
function stringAt(meta: Record<string, unknown>, key: string): string | undefined {
  const value = Object.hasOwn(meta, key) ? meta[key] : undefined;
  return typeof value === "string" ? value : undefined;
}

/** Whether `meta[key]` is a string that `values` lists. */
function listedIn(meta: Record<string, unknown>, match: MetadataSet): boolean {
  const value = stringAt(meta, match.key);
  return value !== undefined && match.values.has(value);
}

function validateMetadataMatch(match: ReplaceItemSetMetadataMatch | undefined): void {
  if (match === undefined) return;
  if (match.key === "") throw new Error("replaceItemSet metadata key must not be empty.");
  if (match.values.length > REPLACE_ITEM_SET_MAX_KEEP) {
    throw new Error(
      `replaceItemSet compares at most ${String(REPLACE_ITEM_SET_MAX_KEEP)} metadata values.`,
    );
  }
}

function validate(
  service: string,
  type: string,
  keep: readonly string[],
  opts: ReplaceItemSetOptions,
): void {
  const allowed = REPLACE_ITEM_SET_TYPES[service];
  if (allowed === undefined) {
    throw new Error(`replaceItemSet is not available to "${service}".`);
  }
  if (!allowed.includes(type)) {
    throw new Error(`replaceItemSet may not sweep "${type}" rows of "${service}".`);
  }
  if (keep.length > REPLACE_ITEM_SET_MAX_KEEP) {
    throw new Error(
      `replaceItemSet keeps at most ${String(REPLACE_ITEM_SET_MAX_KEEP)} external ids.`,
    );
  }
  if (opts.endBeforeMs !== undefined && !Number.isFinite(opts.endBeforeMs)) {
    throw new Error("replaceItemSet endBeforeMs must be a finite number.");
  }
  if (opts.externalIdPrefix !== undefined && opts.externalIdPrefix === "") {
    throw new Error("replaceItemSet externalIdPrefix must not be empty.");
  }
  if (Array.isArray(opts.metadataIn) && opts.metadataIn.length === 0) {
    throw new Error("replaceItemSet metadataIn must not be an empty list.");
  }
  for (const match of matchList(opts.metadataIn)) validateMetadataMatch(match);
  validateMetadataMatch(opts.metadataNotIn);
}

/** The metadata-reading narrowings; each one only ever removes a row from the candidates. */
function metadataNarrowingKeeps(row: CandidateRow, opts: Narrowing): boolean {
  const meta = metadataOf(row.metadata);
  if (opts.endBeforeMs !== undefined) {
    const end = endMsOf(meta);
    if (end === undefined || end >= opts.endBeforeMs) return false;
  }
  if (!opts.metadataIn.every((match) => meta !== undefined && listedIn(meta, match))) return false;
  const notIn = opts.metadataNotIn;
  if (notIn === undefined) return true;
  if (meta === undefined || listedIn(meta, notIn)) return false;
  return !notIn.presentOnly || (stringAt(meta, notIn.key) ?? "") !== "";
}

function isCandidate(row: CandidateRow, keepSet: ReadonlySet<string>, opts: Narrowing): boolean {
  if (keepSet.has(row.external_id)) return false;
  if (opts.externalIdPrefix !== undefined && !row.external_id.startsWith(opts.externalIdPrefix)) {
    return false;
  }
  return metadataNarrowingKeeps(row, opts);
}

/**
 * The rows of one (service, type) whose `external_id` starts with ?3. The range lets SQLite seek in
 * UNIQUE(service, external_id) instead of reading every row of the type (`+type` keeps it off the
 * type index); `substr` then drops anything else the range lets through.
 */
export const ITEM_SET_PREFIX_SQL =
  "SELECT id, external_id, metadata FROM item WHERE service = ?1 AND +type = ?2 " +
  "AND external_id >= ?3 AND external_id < ?3 || char(1114111) " +
  "AND substr(external_id, 1, length(?3)) = ?3";

/**
 * Deletes the rows of (`service`, `type`) that are CANDIDATES and whose `external_id` is not in
 * `keep`; returns the deleted count. The candidate set is every row of the pair, narrowed by
 * `opts.externalIdPrefix`, `opts.endBeforeMs`, `opts.metadataIn` and `opts.metadataNotIn` (all
 * narrow; they never widen). Only the rows starting with `externalIdPrefix` are loaded when it is
 * given (the prefix is matched in SQL, then again in JS); the other narrowings run in JS. The service is the
 * capability's closure, never a caller parameter. Each row goes through `deleteItemByPrimaryKey`,
 * the delete path of `deleteItem` (graph entities, then the row; FTS, embeddings and the V91
 * snapshot follow by trigger), inside ONE transaction: a failure leaves every row in place.
 * Metadata is parsed in JS with try/catch (`json_extract` raises on malformed JSON).
 */
export function replaceItemSetRows(
  db: Database,
  service: string,
  type: string,
  keep: readonly string[],
  opts: ReplaceItemSetOptions = {},
): number {
  validate(service, type, keep, opts);
  const keepSet = new Set(keep);
  // The prefix narrows in SQL too, so a caller that prunes one file's rows at a time (the
  // filesystem symbol pass) loads only those rows rather than the whole (service, type) set.
  // `substr` over `length(?)` counts characters on both sides and needs no `LIKE`
  // escaping; the JS `startsWith` in `isCandidate` stays the narrowing of record. SQLite's `length()` stops at the
  // first NUL, so a prefix containing one skips the SQL narrowing (it would match nothing there).
  const prefix = opts.externalIdPrefix;
  const rows = (
    prefix === undefined || prefix.includes("\0")
      ? db
          .query("SELECT id, external_id, metadata FROM item WHERE service = ? AND type = ?")
          .all(service, type)
      : db.query(ITEM_SET_PREFIX_SQL).all(service, type, prefix)
  ) as CandidateRow[];
  const narrowing: Narrowing = {
    ...opts,
    metadataIn: matchList(opts.metadataIn).map(metadataSet),
    metadataNotIn:
      opts.metadataNotIn === undefined
        ? undefined
        : {
            ...metadataSet(opts.metadataNotIn),
            presentOnly: opts.metadataNotIn.presentOnly === true,
          },
  };
  const doomed = rows.filter((row) => isCandidate(row, keepSet, narrowing));
  if (doomed.length === 0) return 0;
  dbTransaction(db, () => {
    for (const row of doomed) deleteItemByPrimaryKey(db, row.id);
  });
  return doomed.length;
}

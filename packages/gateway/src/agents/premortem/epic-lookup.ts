/** Turning an epic reference into one indexed epic: of Jira, Linear, monday.com or Azure DevOps. */

import type { Database } from "bun:sqlite";
import { resolveLinearProject } from "../../premortem/linear-project-ref.ts";
import {
  AZURE_DEVOPS_TRACKER,
  type EpicTracker,
  type EpicTrackerId,
  JIRA_TRACKER,
  LINEAR_TRACKER,
  MONDAY_TRACKER,
} from "../../trackers/epics.ts";
import { epicTrackerFor, trackerFor } from "../../trackers/registry.ts";
import type { PremortemContext } from "./context-types.ts";

/**
 * Where a reference points. "PROJ-120" and "jira:PROJ-120" are a Jira epic; "linear:<ref>" (the slug
 * id, the project URL, the UUID or the exact name) and a bare `https://linear.app/...` URL are a
 * Linear project; "AB#120" is an Azure DevOps epic; any OTHER prefix names a tracker pre-mortem does not cover, which the foreign
 * branch in `buildPremortemBrief` recognizes from the prefix alone and never touches the database for.
 */
type EpicRefRoute =
  | { readonly kind: EpicTrackerId; readonly key: string }
  | { readonly kind: "foreign"; readonly prefix: string };

const LINEAR_URL_RE = /^https?:\/\/(?:[a-z0-9-]+\.)?linear\.app(?:[/?#]|$)/i;
const AZURE_REF_RE = /^AB#(\d+)$/i;

export function routeEpicRef(ref: string): EpicRefRoute {
  if (LINEAR_URL_RE.test(ref)) {
    return { kind: "linear", key: ref };
  }
  const azure = AZURE_REF_RE.exec(ref)?.[1];
  if (azure !== undefined) return { kind: "azure_devops", key: azure };
  const idx = ref.indexOf(":");
  if (idx === -1) return { kind: "jira", key: ref };
  const prefix = ref.slice(0, idx);
  const key = ref.slice(idx + 1);
  const tracker = epicTrackerFor(prefix.toLowerCase());
  if (tracker !== undefined) return { kind: tracker.id, key };
  return { kind: "foreign", prefix };
}

type RawTypedItemRow = {
  id: string;
  display_key: string;
  title: string;
  issue_type: string | null;
  created_at_ms: number | null;
};

/**
 * Looks up ANY item of the tracker at `key`, regardless of its issue type — a single
 * query the caller then interprets, so a genuinely-absent key ("not found")
 * and an indexed-but-wrong-type key (e.g. a renamed or localized `issue_type`
 * such as `Épica`) can be told apart and reported with the cause actually
 * checked, rather than both collapsing into the same false "not found" claim.
 */
// lane-census: scope=issue service=jira,azure_devops
function lookupTypedItem(db: Database, tracker: EpicTracker, key: string): RawTypedItemRow | null {
  return db
    .query(
      `SELECT id, ${tracker.displayKeySql("item")} AS display_key, title,
              CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.issue_type') END AS issue_type,
              CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.created_at_ms') END AS created_at_ms
         FROM item
        WHERE service = ? AND external_id = ?`,
    )
    .get(tracker.service, key) as RawTypedItemRow | null;
}

/**
 * Resolve an epic key to its indexed row, or throw explaining exactly which check
 * failed.
 *
 * The two failures are deliberately distinct. A missing row is "not found". A row of the
 * wrong type is NOT — an item exists at this key, and saying "not found" would assert a
 * cause that is not true. The syncs store the tracker's own type name verbatim
 * (admins rename types, non-English instances localize them), so the message states what
 * was checked rather than guessing why.
 *
 * Split out of {@link buildPremortemBrief} to bring it under the cognitive-complexity gate
 * (Sonar `S3776`); it is also a coherent step on its own — resolve, or refuse with a
 * reason.
 */
function requireIndexedTypedEpic(
  db: PremortemContext["db"],
  epicRef: string,
  tracker: EpicTracker,
  key: string,
): ResolvedEpic {
  const product = trackerFor(tracker.service)?.label ?? tracker.service;
  const rawRow = lookupTypedItem(db, tracker, key);
  if (rawRow === null) {
    throw new Error(`pre-mortem: '${epicRef}' was not found in the local ${product} index`);
  }
  if (rawRow.issue_type !== "Epic") {
    const typeDesc =
      rawRow.issue_type === null ? "no recorded issue type" : `type \`${rawRow.issue_type}\``;
    throw new Error(
      `pre-mortem: '${epicRef}' is indexed with ${typeDesc}, not the literal ${product} type ` +
        "`Epic` pre-mortem requires (a renamed or localized type name is not recognized)",
    );
  }
  return {
    tracker,
    itemId: rawRow.id,
    key: rawRow.display_key,
    title: rawRow.title,
    createdAtMs: rawRow.created_at_ms,
  };
}

/** A monday.com item by its id, refused when no indexed item names it as its parent. */
function requireIndexedMondayParent(
  db: PremortemContext["db"],
  epicRef: string,
  key: string,
): ResolvedEpic {
  // lane-census: scope=issue service=monday
  const row = db
    .query(
      `SELECT id, title,
              CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.created_at_ms') END AS created_at_ms,
              ${MONDAY_TRACKER.isEpicSql("item")} AS has_subitems
         FROM item
        WHERE service = 'monday' AND external_id = ?`,
    )
    .get(key) as {
    id: string;
    title: string;
    created_at_ms: number | null;
    has_subitems: number | null;
  } | null;
  if (row === null) {
    throw new Error(`pre-mortem: '${epicRef}' was not found in the local monday.com index`);
  }
  if (row.has_subitems !== 1) {
    throw new Error(
      `pre-mortem: '${epicRef}' is indexed, but no indexed subitem names it as its parent. ` +
        "Pre-mortem reads a monday.com item that has subitems.",
    );
  }
  return {
    tracker: MONDAY_TRACKER,
    itemId: row.id,
    key: `monday:${key}`,
    title: row.title,
    createdAtMs: row.created_at_ms,
  };
}

/** The epic a brief is about, whichever tracker it came from. */
type ResolvedEpic = {
  readonly tracker: EpicTracker;
  readonly itemId: string;
  /** The human reference (a Jira key, a Linear slug id / name, `monday:<id>`, `AB#<number>`); never a Linear UUID. */
  readonly key: string;
  readonly title: string;
  readonly createdAtMs: number | null;
};

/**
 * Resolves the route to ONE indexed epic or throws a clear error (never an empty brief).
 */
export function requireIndexedEpic(
  db: PremortemContext["db"],
  epicRef: string,
  route: { readonly kind: EpicTrackerId; readonly key: string },
): ResolvedEpic {
  if (route.kind === "linear") {
    const project = resolveLinearProject(db, epicRef, route.key);
    return {
      tracker: LINEAR_TRACKER,
      itemId: project.itemId,
      key: project.displayKey,
      title: project.title,
      createdAtMs: project.createdAtMs,
    };
  }
  if (route.kind === "monday") {
    return requireIndexedMondayParent(db, epicRef, route.key);
  }
  const tracker = route.kind === "azure_devops" ? AZURE_DEVOPS_TRACKER : JIRA_TRACKER;
  return requireIndexedTypedEpic(db, epicRef, tracker, route.key);
}

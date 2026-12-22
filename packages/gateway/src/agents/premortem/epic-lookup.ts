/** Turning an epic reference into one indexed Jira epic or Linear project. */

import type { Database } from "bun:sqlite";
import { type EpicTracker, JIRA_TRACKER, LINEAR_TRACKER } from "../../premortem/epic-tracker.ts";
import { resolveLinearProject } from "../../premortem/linear-project-ref.ts";
import type { PremortemContext } from "./context-types.ts";

/**
 * Where a reference points. "PROJ-120" and "jira:PROJ-120" are a Jira epic; "linear:<ref>" (the slug
 * id, the project URL, the UUID or the exact name) and a bare `https://linear.app/...` URL are a
 * Linear project; any OTHER prefix names a tracker pre-mortem does not cover, which the foreign
 * branch in `buildPremortemBrief` recognizes from the prefix alone and never touches the database for.
 */
type EpicRefRoute =
  | { readonly kind: "jira"; readonly key: string }
  | { readonly kind: "linear"; readonly key: string }
  | { readonly kind: "foreign"; readonly prefix: string };

const LINEAR_URL_RE = /^https?:\/\/(?:[a-z0-9-]+\.)?linear\.app(?:[/?#]|$)/i;

export function routeEpicRef(ref: string): EpicRefRoute {
  if (LINEAR_URL_RE.test(ref)) {
    return { kind: "linear", key: ref };
  }
  const idx = ref.indexOf(":");
  if (idx === -1) return { kind: "jira", key: ref };
  const prefix = ref.slice(0, idx);
  const key = ref.slice(idx + 1);
  const lowered = prefix.toLowerCase();
  if (lowered === "jira") return { kind: "jira", key };
  if (lowered === "linear") return { kind: "linear", key };
  return { kind: "foreign", prefix };
}

type RawJiraItemRow = {
  id: string;
  external_id: string;
  title: string;
  issue_type: string | null;
  created_at_ms: number | null;
};

/**
 * Looks up ANY Jira item at `key`, regardless of its issue type — a single
 * query the caller then interprets, so a genuinely-absent key ("not found")
 * and an indexed-but-wrong-type key (e.g. a renamed or localized `issue_type`
 * such as `Épica`) can be told apart and reported with the cause actually
 * checked, rather than both collapsing into the same false "not found" claim.
 */
// lane-census: scope=issue service=jira
function lookupJiraItem(db: Database, key: string): RawJiraItemRow | null {
  return db
    .query(
      `SELECT id, external_id, title,
              CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.issue_type') END AS issue_type,
              CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.created_at_ms') END AS created_at_ms
         FROM item
        WHERE service = 'jira' AND external_id = ?`,
    )
    .get(key) as RawJiraItemRow | null;
}

/**
 * Resolve an epic key to its indexed Jira row, or throw explaining exactly which check
 * failed.
 *
 * The two failures are deliberately distinct. A missing row is "not found". A row of the
 * wrong type is NOT — an item exists at this key, and saying "not found" would assert a
 * cause that is not true. `jira-sync.ts` stores the raw Jira issue-type name verbatim
 * (admins rename types, non-English instances localize them), so the message states what
 * was checked rather than guessing why.
 *
 * Split out of {@link buildPremortemBrief} to bring it under the cognitive-complexity gate
 * (Sonar `S3776`); it is also a coherent step on its own — resolve, or refuse with a
 * reason.
 */
function requireIndexedJiraEpic(
  db: PremortemContext["db"],
  epicRef: string,
  key: string,
): NonNullable<ReturnType<typeof lookupJiraItem>> {
  const rawRow = lookupJiraItem(db, key);
  if (rawRow === null) {
    throw new Error(`pre-mortem: '${epicRef}' was not found in the local Jira index`);
  }
  if (rawRow.issue_type !== "Epic") {
    const typeDesc =
      rawRow.issue_type === null ? "no recorded issue type" : `type \`${rawRow.issue_type}\``;
    throw new Error(
      `pre-mortem: '${epicRef}' is indexed with ${typeDesc}, not the literal Jira type ` +
        "`Epic` pre-mortem requires (a renamed or localized type name is not recognized)",
    );
  }
  return rawRow;
}

/** The epic a brief is about, whichever tracker it came from. */
type ResolvedEpic = {
  readonly tracker: EpicTracker;
  readonly itemId: string;
  /** The human reference (a Jira key, or a Linear slug id / name); never a Linear UUID. */
  readonly key: string;
  readonly title: string;
  readonly createdAtMs: number | null;
};

/**
 * Resolves the route to ONE indexed epic or throws a clear error (never an empty brief): a Jira key
 * through {@link requireIndexedJiraEpic}, a Linear reference through `resolveLinearProject`.
 */
export function requireIndexedEpic(
  db: PremortemContext["db"],
  epicRef: string,
  route: { readonly kind: "jira" | "linear"; readonly key: string },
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
  const row = requireIndexedJiraEpic(db, epicRef, route.key);
  return {
    tracker: JIRA_TRACKER,
    itemId: row.id,
    key: row.external_id,
    title: row.title,
    createdAtMs: row.created_at_ms,
  };
}

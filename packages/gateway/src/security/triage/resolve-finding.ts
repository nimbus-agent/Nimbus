// packages/gateway/src/security/triage/resolve-finding.ts
// Phase 12 slice 5 (T9): which indexed finding a `security.triage` call names, and the identifying tool
// input of its triage target (T5). `finding` is an item id (`semgrep:…`), the same id as `item:<id>`, or
// a brief `groupKey`. An item id is looked up in `item` whatever its finding status, so a suppressed or
// resolved finding can be reopened. A group key is resolved over the open AND suppressed groups to
// exactly one triageable member, else refused with the member ids, so a triage never lands on a finding
// the owner did not name. Reads only; nothing here reaches a vendor.
import type { Database } from "bun:sqlite";
import { stripLineStructureChars } from "../../agents/_lib/render.ts";
import {
  type SecurityTriageItem,
  securityTriageTarget,
} from "../../connectors/connector-writes/security.ts";
import { listFindingGroups } from "../findings/finding-query.ts";

export type ResolvedTriageFinding =
  | {
      readonly ok: true;
      readonly itemId: string;
      /** The target's `<service>:<item type>` (the verb table's key). */
      readonly targetKey: string;
      readonly actionType: string;
      /** The identifying tool input (the finding's id or key); the verb's keys are added by the caller. */
      readonly input: Readonly<Record<string, unknown>>;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly itemId?: string;
      readonly actionType?: string;
    };

interface ItemRow {
  readonly id: string;
  readonly service: string;
  readonly type: string;
  readonly external_id: string;
  readonly metadata: string | null;
}

const ITEM_PREFIX = "item:";

function itemRow(db: Database, id: string): ItemRow | undefined {
  const row = db
    .query("SELECT id, service, type, external_id, metadata FROM item WHERE id = ?")
    .get(id) as ItemRow | null;
  return row ?? undefined;
}

/** The item's metadata as an object; anything else (absent, unparseable, an array) reads as `{}`. */
function metadataOf(raw: string | null): Readonly<Record<string, unknown>> {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * The brief prints item ids stripped of control and format characters, so an id that really holds one is
 * printed in a form the exact lookup misses. Match the input against the stripped ids of the service it
 * names (the part before the first `:`); more than one match is refused, never picked. The last resort: it
 * runs only when no exact item id and no group key matched, so the scan of the service is on the miss path.
 */
function strippedItem(
  db: Database,
  printed: string,
): ItemRow | { readonly ok: false; readonly reason: string } | undefined {
  const colon = printed.indexOf(":");
  if (colon <= 0) return undefined;
  const rows = db
    .query("SELECT id, service, type, external_id, metadata FROM item WHERE service = ?")
    .all(printed.slice(0, colon)) as ItemRow[];
  const hits = rows.filter((r) => stripLineStructureChars(r.id) === printed);
  if (hits.length <= 1) return hits[0];
  const ids = hits.map((r) => JSON.stringify(r.id)).join(", ");
  return {
    ok: false,
    reason: `${printed} names ${String(hits.length)} findings (${ids}); they differ only by hidden characters`,
  };
}

const NOT_TRIAGEABLE =
  "is not a finding Nimbus can triage (only Semgrep findings, SonarQube vulnerabilities and security hotspots, and GitGuardian secret incidents are)";

/** The target and tool input of one item, or why it cannot be triaged. */
function resolveItem(row: ItemRow): ResolvedTriageFinding {
  const target = securityTriageTarget(row.service, row.type);
  if (target === undefined) {
    return { ok: false, itemId: row.id, reason: `${row.id} ${NOT_TRIAGEABLE}` };
  }
  const item: SecurityTriageItem = {
    externalId: row.external_id,
    metadata: metadataOf(row.metadata),
  };
  const refused = target.notTriageable(item);
  if (refused !== undefined) {
    return { ok: false, itemId: row.id, actionType: target.actionType, reason: refused };
  }
  const built = target.targetInput(item);
  if (!built.ok) {
    return { ok: false, itemId: row.id, actionType: target.actionType, reason: built.reason };
  }
  return {
    ok: true,
    itemId: row.id,
    targetKey: `${target.service}:${target.itemType}`,
    actionType: target.actionType,
    input: built.input,
  };
}

/** A brief group key, over the open and suppressed groups, to its one triageable member; undefined: no group. */
function resolveGroup(
  db: Database,
  key: string,
  projectRepos: Readonly<Record<string, string>>,
): ResolvedTriageFinding | undefined {
  const groups = listFindingGroups(db, { projectRepos, includeSuppressed: true }).filter(
    // The brief prints the key stripped of control and format characters; either spelling names it.
    (g) => g.groupKey === key || stripLineStructureChars(g.groupKey) === key,
  );
  const group = groups[0];
  if (group === undefined) return undefined;
  if (groups.length > 1) {
    // Two keys that differ only by stripped characters: never pick one silently.
    const keys = groups.map((g) => JSON.stringify(g.groupKey)).join(", ");
    return {
      ok: false,
      reason: `${key} names ${String(groups.length)} finding groups (${keys}); triage one by its item id`,
    };
  }
  const ids = group.members.map((m) => m.itemId);
  const triageable: ResolvedTriageFinding[] = [];
  for (const id of ids) {
    const row = itemRow(db, id);
    const out = row === undefined ? undefined : resolveItem(row);
    if (out?.ok === true) triageable.push(out);
  }
  const only = triageable[0];
  if (triageable.length === 1 && only !== undefined) return only;
  if (triageable.length === 0) {
    return {
      ok: false,
      reason: `no finding in group ${key} can be triaged (${ids.join(", ")})`,
    };
  }
  const named = triageable.map((t) => (t.ok ? t.itemId : "")).join(", ");
  return {
    ok: false,
    reason: `finding group ${key} names ${String(triageable.length)} findings that can be triaged (${named}); triage one by its item id`,
  };
}

/**
 * The finding `finding` names, its triage target and identifying tool input; or why it is refused.
 * `projectRepos` is `[security.project_repos]`, so a group key matches the brief's.
 */
export function resolveTriageFinding(
  db: Database,
  finding: string,
  projectRepos: Readonly<Record<string, string>>,
): ResolvedTriageFinding {
  if (finding.startsWith(ITEM_PREFIX)) {
    const id = finding.slice(ITEM_PREFIX.length);
    const row = itemRow(db, id) ?? strippedItem(db, id);
    if (row === undefined) return { ok: false, reason: `no finding ${id} is in the index` };
    return "reason" in row ? row : resolveItem(row);
  }
  // Exact item id, then a group key, then (last) an item id printed without its hidden characters.
  const exact = itemRow(db, finding);
  if (exact !== undefined) return resolveItem(exact);
  const group = resolveGroup(db, finding, projectRepos);
  if (group !== undefined) return group;
  const stripped = strippedItem(db, finding);
  if (stripped === undefined) {
    return { ok: false, reason: `no finding or finding group ${finding} is in the index` };
  }
  return "reason" in stripped ? stripped : resolveItem(stripped);
}

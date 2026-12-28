import type { Database } from "bun:sqlite";
import { deterministicGraphEntityId, graphRelationExists } from "../graph/relationship-graph.ts";
import { currentPersonId } from "../people/person-store.ts";

export const GRAPH_RELATION_KINDS = ["owned_by", "upstream_of", "downstream_of"] as const;
export type GraphRelationKind = (typeof GRAPH_RELATION_KINDS)[number];

export type GraphTarget = {
  type: string;
  externalId: string;
};

export type GraphPredicate = {
  relation: GraphRelationKind;
  target: GraphTarget;
};

export type ParseGraphPredicateResult =
  | { ok: true; predicate: GraphPredicate }
  | { ok: false; error: string };

const OWNED_BY_UNDERLYING = ["assigned", "authored", "opened", "posted"] as const;
const UPSTREAM_UNDERLYING = [
  "belongs_to",
  "targets",
  "in_repo",
  "defined_in",
  "depends_on",
] as const;

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isGraphRelationKind(v: unknown): v is GraphRelationKind {
  return typeof v === "string" && (GRAPH_RELATION_KINDS as readonly string[]).includes(v);
}

function validateTarget(raw: unknown): GraphTarget | string {
  if (!isRecord(raw)) {
    return "target must be an object";
  }
  const type = raw["type"];
  if (typeof type !== "string" || type.trim() === "") {
    return "target.type must be a non-empty string";
  }
  const externalId = raw["externalId"];
  if (typeof externalId !== "string" || externalId.trim() === "") {
    return "target.externalId must be a non-empty string";
  }
  return { type: type.trim(), externalId: externalId.trim() };
}

export function parseGraphPredicate(json: string): ParseGraphPredicateResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return { ok: false, error: "graph_predicate_json is not valid JSON" };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: "graph_predicate_json must be a JSON object" };
  }
  const relation = parsed["relation"];
  if (!isGraphRelationKind(relation)) {
    return {
      ok: false,
      error: `relation must be one of ${GRAPH_RELATION_KINDS.join(", ")}`,
    };
  }
  const targetResult = validateTarget(parsed["target"]);
  if (typeof targetResult === "string") {
    return { ok: false, error: targetResult };
  }
  return { ok: true, predicate: { relation, target: targetResult } };
}

export type CandidateRelation = {
  relation: GraphRelationKind;
  description: string;
  underlyingRelationTypes: readonly string[];
};

export function listCandidateGraphRelations(): readonly CandidateRelation[] {
  return [
    {
      relation: "owned_by",
      description:
        "Item is assigned to the target person, or was authored, opened, or posted by them. " +
        "Of an alert, an incident and a deployment, only an incident has such a person.",
      underlyingRelationTypes: OWNED_BY_UNDERLYING,
    },
    {
      relation: "upstream_of",
      description:
        "Item has a direct outgoing edge to the target entity. " +
        "No alert, incident or deployment has one, so a watcher with it does not fire.",
      underlyingRelationTypes: UPSTREAM_UNDERLYING,
    },
    {
      relation: "downstream_of",
      description:
        "Target entity has a direct outgoing edge to the item. " +
        "No alert, incident or deployment has one, so a watcher with it does not fire.",
      underlyingRelationTypes: UPSTREAM_UNDERLYING,
    },
  ];
}

/** An item's node has the item's id as its key, not the id the item has at its service. */
type ItemRef = { readonly id: string; readonly type: string };

/**
 * Tells which items have the predicate's relation to its target. A person is looked up here, once: the predicate may
 * hold the id of someone who turned out to be another person since.
 */
export function graphPredicateMatcher(
  db: Database,
  { relation, target }: GraphPredicate,
): (item: ItemRef) => boolean {
  const targetKey =
    target.type === "person" ? currentPersonId(db, target.externalId) : target.externalId;
  const targetNode = deterministicGraphEntityId(target.type, targetKey);
  const edges = relation === "owned_by" ? OWNED_BY_UNDERLYING : UPSTREAM_UNDERLYING;
  return (item) => {
    const itemNode = deterministicGraphEntityId(item.type, item.id);
    const [from, to] = relation === "upstream_of" ? [itemNode, targetNode] : [targetNode, itemNode];
    return edges.some((edge) => graphRelationExists(db, from, to, edge));
  };
}

export type ValidateCountContext = {
  db: Database;
  predicate: GraphPredicate;
  sinceMs: number;
  /** Counts only items of this type; without it, items of every type. */
  itemType?: string;
  maxScan?: number;
};

export function countItemsMatchingGraphPredicate(ctx: ValidateCountContext): number {
  const { db, predicate, sinceMs, itemType, maxScan = 5_000 } = ctx;
  const ofType = itemType === undefined ? [] : [itemType];
  const candidates = db
    .query(
      `SELECT id, type FROM item
       WHERE modified_at > ? ${itemType === undefined ? "" : "AND type = ?"}
       ORDER BY modified_at DESC
       LIMIT ?`,
    )
    .all(sinceMs, ...ofType, maxScan) as ItemRef[];
  return candidates.filter(graphPredicateMatcher(db, predicate)).length;
}

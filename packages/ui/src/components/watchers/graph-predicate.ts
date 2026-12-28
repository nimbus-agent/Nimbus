/** The graph predicate a watcher may carry, and the JSON the gateway takes for it. */

import type { GraphRelationKind } from "../../ipc/types";

export interface GraphPredicateFields {
  relation: GraphRelationKind;
  targetType: string;
  targetId: string;
}

export function buildGraphPredicateJson(fields: GraphPredicateFields): string {
  return JSON.stringify({
    relation: fields.relation,
    target: { type: fields.targetType, externalId: fields.targetId },
  });
}

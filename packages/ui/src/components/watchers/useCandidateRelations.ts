import { type Dispatch, type SetStateAction, useEffect, useState } from "react";
import { createIpcClient } from "../../ipc/client";
import type { CandidateRelation } from "../../ipc/types";
import type { GraphPredicateFields } from "./graph-predicate";

/** Shown when the gateway cannot list the relations. */
const FALLBACK_RELATIONS: readonly CandidateRelation[] = [
  {
    relation: "owned_by",
    description: "Assigned to the target, or authored, opened, or posted by them",
    underlyingRelationTypes: [],
  },
  {
    relation: "upstream_of",
    description: "Direct outgoing edge to target",
    underlyingRelationTypes: [],
  },
  {
    relation: "downstream_of",
    description: "Target has outgoing edge to item",
    underlyingRelationTypes: [],
  },
];

/** The graph relations a watcher can be narrowed by; the first one becomes the selected one. */
export function useCandidateRelations(
  setGraphFields: Dispatch<SetStateAction<GraphPredicateFields>>,
): readonly CandidateRelation[] {
  const [candidateRelations, setCandidateRelations] = useState<readonly CandidateRelation[]>([]);

  useEffect(() => {
    createIpcClient()
      .watcherListCandidateRelations()
      .then((r) => {
        setCandidateRelations(r.relations);
        const first = r.relations[0];
        if (first) {
          setGraphFields((prev) => ({ ...prev, relation: first.relation }));
        }
      })
      .catch(() => {
        setCandidateRelations(FALLBACK_RELATIONS);
      });
  }, [setGraphFields]);

  return candidateRelations;
}

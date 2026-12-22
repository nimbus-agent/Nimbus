import { type SyntheticEvent, useState } from "react";
import { createIpcClient } from "../../ipc/client";
import type { WatcherCreateParams } from "../../ipc/types";
import {
  ACTION_TYPES,
  type ConditionType,
  DEFAULT_CONDITION_JSON,
  DEFAULT_CONDITION_TYPE,
} from "./condition-types";
import { buildGraphPredicateJson, type GraphPredicateFields } from "./graph-predicate";
import { useCandidateRelations } from "./useCandidateRelations";

/** The Create Watcher form: its fields, whether it can be submitted, and the create call. */
export function useCreateWatcherForm(onCreated: () => void) {
  const [name, setName] = useState("");
  const [conditionType, setConditionType] = useState<ConditionType>(DEFAULT_CONDITION_TYPE);
  const [conditionJson, setConditionJson] = useState(DEFAULT_CONDITION_JSON);
  // Orthogonal to the condition type: the engine applies `graph_predicate_json` to whichever kind
  // the watcher carries, so any of the three can be narrowed by a graph predicate.
  const [useGraphPredicate, setUseGraphPredicate] = useState(false);
  const [graphFields, setGraphFields] = useState<GraphPredicateFields>({
    relation: "owned_by",
    targetType: "",
    targetId: "",
  });
  const [actionType, setActionType] = useState<string>(ACTION_TYPES[0]);
  const [actionJson, setActionJson] = useState("{}");
  const candidateRelations = useCandidateRelations(setGraphFields);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: SyntheticEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const params: WatcherCreateParams = {
        name: name.trim(),
        conditionType,
        conditionJson,
        actionType,
        actionJson,
        ...(useGraphPredicate ? { graphPredicateJson: buildGraphPredicateJson(graphFields) } : {}),
      };
      await createIpcClient().watcherCreate(params);
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  const graphSubmitDisabled =
    useGraphPredicate &&
    (graphFields.targetType.trim() === "" || graphFields.targetId.trim() === "");

  return {
    name,
    setName,
    conditionType,
    setConditionType,
    conditionJson,
    setConditionJson,
    useGraphPredicate,
    setUseGraphPredicate,
    graphFields,
    setGraphFields,
    actionType,
    setActionType,
    actionJson,
    setActionJson,
    candidateRelations,
    submitting,
    error,
    submitDisabled: submitting || name.trim() === "" || graphSubmitDisabled,
    handleSubmit,
  };
}

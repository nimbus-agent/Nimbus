import { asRecord } from "../ipc/connector-rpc-shared.ts";
import { parseGraphPredicate } from "./graph-predicate.ts";
import { supportsAffectedServiceFilter, watcherConditionKind } from "./watcher-condition-kinds.ts";

/** The one action the engine performs. Rows saved earlier with another one still only notify. */
export const WATCHER_ACTION_TYPE = "notify";

export type WatcherDefinition = {
  readonly conditionType: string;
  readonly conditionJson: string;
  readonly actionType: string;
  readonly graphPredicateJson: string | null;
};

function parseJson(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return undefined;
  }
}

/** What is wrong with the filter, or `undefined`. A filter value the engine would ignore WIDENS the watcher. */
function filterProblem(d: WatcherDefinition, supportsAffectedService: boolean): string | undefined {
  const parsed = parseJson(d.conditionJson);
  if (parsed === undefined) return "The condition is not valid JSON";
  const filter = asRecord(asRecord(parsed)?.["filter"]);
  if (filter === undefined) {
    return 'The condition needs a "filter" object, or the watcher could never fire. Use { "filter": {} } for every service';
  }
  for (const key of ["service", "affectedService"]) {
    if (filter[key] !== undefined && typeof filter[key] !== "string") {
      return `filter.${key} must be a text value`;
    }
  }
  if (filter["affectedService"] !== undefined && !supportsAffectedService) {
    return (
      `conditionType "${d.conditionType}" does not support a filter.affectedService — ` +
      "no graph entity carries an affected service for it, so the watcher could never fire"
    );
  }
  return undefined;
}

export const unsupportedConditionType = (conditionType: string): string =>
  `Unsupported conditionType "${conditionType}" — the watcher engine cannot evaluate it`;

/** Why the engine could not run this watcher as written, or `undefined` when it can. */
export function watcherDefinitionProblem(d: WatcherDefinition): string | undefined {
  const kind = watcherConditionKind(d.conditionType);
  if (kind === undefined) return unsupportedConditionType(d.conditionType);
  const problem = filterProblem(d, supportsAffectedServiceFilter(kind));
  if (problem !== undefined) return problem;
  if (d.graphPredicateJson !== null && d.graphPredicateJson !== "") {
    const predicate = parseGraphPredicate(d.graphPredicateJson);
    if (!predicate.ok) return predicate.error;
  }
  if (d.actionType !== WATCHER_ACTION_TYPE) {
    return `Unsupported actionType "${d.actionType}" — a watcher can only notify`;
  }
  return undefined;
}

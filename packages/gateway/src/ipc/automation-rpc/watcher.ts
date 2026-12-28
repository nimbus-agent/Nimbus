import type { Database } from "bun:sqlite";
import {
  countItemsMatchingGraphPredicate,
  listCandidateGraphRelations,
  parseGraphPredicate,
} from "../../automation/graph-predicate.ts";
import { watcherConditionKind } from "../../automation/watcher-condition-kinds.ts";
import {
  unsupportedConditionType,
  watcherDefinitionProblem,
} from "../../automation/watcher-definition.ts";
import { listWatcherHistory } from "../../automation/watcher-history.ts";
import {
  deleteWatcher,
  insertWatcher,
  listWatchers,
  setWatcherEnabled,
} from "../../automation/watcher-store.ts";
import {
  type AutomationHandler,
  AutomationRpcError,
  type Hit,
  requireNumber,
  requireString,
} from "./shared.ts";

/** The type of item a condition looks at; undefined without a condition, as an older desktop app asks. */
function watchedItemType(conditionType: unknown): string | undefined {
  if (typeof conditionType !== "string") return undefined;
  const kind = watcherConditionKind(conditionType);
  if (kind === undefined) {
    throw new AutomationRpcError(-32602, unsupportedConditionType(conditionType));
  }
  return kind.itemType;
}

function handleValidateCondition(rec: Record<string, unknown> | undefined, db: Database): Hit {
  const graphPredicateJson = requireString(rec, "graphPredicateJson");
  const sinceMs = requireNumber(rec, "sinceMs");
  const parsed = parseGraphPredicate(graphPredicateJson);
  if (!parsed.ok) {
    throw new AutomationRpcError(-32602, parsed.error);
  }
  const itemType = watchedItemType(rec?.["conditionType"]);
  const matchCount = countItemsMatchingGraphPredicate({
    db,
    predicate: parsed.predicate,
    sinceMs,
    ...(itemType === undefined ? {} : { itemType }),
  });
  return { kind: "hit", value: { matchCount } };
}

export const WATCHER_HANDLERS: Readonly<Record<string, AutomationHandler>> = {
  "watcher.list": (_rec, ctx) => ({
    kind: "hit",
    value: { watchers: listWatchers(ctx.db) },
  }),

  "watcher.create": (rec, ctx) => {
    const graphPredicateJson =
      rec !== undefined && typeof rec["graphPredicateJson"] === "string"
        ? rec["graphPredicateJson"]
        : null;
    const name = requireString(rec, "name");
    const conditionType = requireString(rec, "conditionType");
    const conditionJson = requireString(rec, "conditionJson");
    const actionType = requireString(rec, "actionType");
    const problem = watcherDefinitionProblem({
      conditionType,
      conditionJson,
      actionType,
      graphPredicateJson,
    });
    if (problem !== undefined) throw new AutomationRpcError(-32602, problem);
    const id = insertWatcher(ctx.db, {
      name,
      enabled: 1,
      condition_type: conditionType,
      condition_json: conditionJson,
      action_type: actionType,
      action_json: requireString(rec, "actionJson"),
      created_at: Date.now(),
      graph_predicate_json: graphPredicateJson,
    });
    return { kind: "hit", value: { id } };
  },

  "watcher.delete": (rec, ctx) => {
    deleteWatcher(ctx.db, requireString(rec, "id"));
    return { kind: "hit", value: { ok: true } };
  },

  "watcher.pause": (rec, ctx) => ({
    kind: "hit",
    value: { ok: setWatcherEnabled(ctx.db, requireString(rec, "id"), false) },
  }),

  "watcher.resume": (rec, ctx) => ({
    kind: "hit",
    value: { ok: setWatcherEnabled(ctx.db, requireString(rec, "id"), true) },
  }),

  "watcher.listCandidateRelations": () => ({
    kind: "hit",
    value: { relations: listCandidateGraphRelations() },
  }),

  "watcher.validateCondition": (rec, ctx) => handleValidateCondition(rec, ctx.db),

  "watcher.listHistory": (rec, ctx) => ({
    kind: "hit",
    value: listWatcherHistory(ctx.db, {
      watcherId: requireString(rec, "watcherId"),
      limit: requireNumber(rec, "limit"),
    }),
  }),
};

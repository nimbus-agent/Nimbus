/** The model's read tools over the local index: ranked search, paging and graph traversal. */
import { createTool } from "@mastra/core/tools";
import { getConnectorHealth } from "../../connectors/health.ts";
import { asRecord } from "../../connectors/unknown-record.ts";
import { withoutAssigneeIds } from "../../guard/assignee-ids.ts";
import type { LocalIndex, TraverseGraphOptions } from "../../index/local-index.ts";
import { retrievalNoteFor } from "../../index/search-retrieval.ts";
import {
  getAgentRequestPointInTimeMs,
  recordGivenItems,
  recordPointInTimeFacts,
} from "../agent-request-context.ts";
import { clipToolString, parseSearchLocalIndexArgs } from "../agent-search-args.ts";
import { givenIndexItem } from "../answer-guard/given-items.ts";
import {
  buildSearchLocalIndexHealthExtras,
  formatConnectorHealthCaveatForIndexSearch,
} from "../connector-health-caveat.ts";
import { buildContextWindow } from "../context-ranker.ts";

function isStringArray(xs: unknown): xs is string[] {
  return Array.isArray(xs) && xs.every((x) => typeof x === "string");
}

export function createIndexTools(deps: {
  readonly localIndex: LocalIndex;
  readonly contextWindowItems: number;
  readonly searchPriority: ReadonlyMap<string, number>;
}) {
  const { contextWindowItems, searchPriority } = deps;

  const searchLocalIndex = createTool({
    id: "searchLocalIndex",
    description:
      "Ranked search of the local SQLite index: FTS5 keywords plus optional semantic (vector) fusion when enabled. Set semantic false for keyword-only. Returns a context window (top full items) plus sourceSummary. When `service` is set, `connectorHealthCaveat` warns if that connector is unhealthy; when `service` is omitted, `connectorHealthCaveats` lists up to 5 warnings for services appearing in the window that are unhealthy — tell the user. Use fetchMoreIndexResults to page within a bucket. It ranks and returns items that MATCH; it cannot answer which items do NOT match. For a negation — PRs that don't touch a path, deployments with no downstream incident, people who haven't reviewed — use findPrsNotTouching, findDeploymentsWithoutIncident or findPeopleWithoutReviews, which prove their substrate before answering.",
    execute: async (inputData: unknown) => {
      const q = asRecord(inputData) ?? {};
      const {
        query,
        service: serviceForQuery,
        semantic,
        contextChunks,
      } = parseSearchLocalIndexArgs(q);
      // Point-in-time turn (`nimbus ask --at`): the instant is read from the request store, never from the
      // model's arguments, so the model cannot lift it. Connector health is a CURRENT fact and is omitted.
      const atMs = getAgentRequestPointInTimeMs();
      if (atMs !== undefined) {
        query.atMs = atMs;
      }
      const {
        items: ranked,
        retrieval,
        pointInTime,
      } = await deps.localIndex.searchRankedAsync(query, {
        searchServicePriority: searchPriority,
        semantic,
        contextChunks,
      });
      if (pointInTime !== undefined) {
        recordPointInTimeFacts(pointInTime);
      }
      const window = buildContextWindow(ranked, contextWindowItems);
      recordGivenItems(window.items.map((item) => givenIndexItem(item, item.indexedType)));
      const db = deps.localIndex.getDatabase();
      const healthExtras =
        atMs === undefined ? buildSearchLocalIndexHealthExtras(db, window, serviceForQuery) : {};
      return {
        totalMatches: window.totalMatches,
        itemsInWindow: window.items.length,
        // The model may be a remote one.
        items: withoutAssigneeIds(window.items),
        sourceSummary: window.sourceSummary,
        note: "Additional matches are collapsed into sourceSummary. Call fetchMoreIndexResults with the same service and indexedType values shown in sourceSummary.type to retrieve more rows (offset starts at 0).",
        ...healthExtras,
        // What the search actually did. Without it a keyword-only result (embedding warming or
        // timed out) or one taken mid-backfill reads to the model as a complete semantic search.
        retrieval,
        ...retrievalNoteFor(retrieval),
      };
    },
  });

  const fetchMoreIndexResults = createTool({
    id: "fetchMoreIndexResults",
    description:
      "Fetch more index rows for a service and indexed type (raw SQLite item.type, e.g. pr, message, file). Matches sourceSummary buckets from searchLocalIndex. Ordered by modified_at descending.",
    // This tool, the next one and the lookup tools have SYNCHRONOUS bodies behind `createTool`'s Promise-returning
    // `execute` contract. `Promise.try` runs the body at call time and turns a throw (SQLite, a
    // malformed row) into a rejection — exactly what an `async` body with nothing to await did.
    execute: (inputData: unknown) =>
      Promise.try(() => {
        const q = asRecord(inputData) ?? {};
        const service = typeof q["service"] === "string" ? clipToolString(q["service"].trim()) : "";
        const indexedType =
          typeof q["indexedType"] === "string" ? clipToolString(q["indexedType"].trim()) : "";
        const offset =
          typeof q["offset"] === "number" && Number.isFinite(q["offset"])
            ? Math.max(0, Math.floor(q["offset"]))
            : 0;
        const limit =
          typeof q["limit"] === "number" && Number.isFinite(q["limit"])
            ? Math.min(100, Math.max(1, Math.floor(q["limit"])))
            : 20;
        if (service === "" || indexedType === "") {
          return { error: "service and indexedType are required strings" };
        }
        const atMs = getAgentRequestPointInTimeMs();
        const items = deps.localIndex.fetchMoreItems(service, indexedType, offset, limit, atMs);
        recordGivenItems(items.map((item) => givenIndexItem(item, indexedType)));
        const db = deps.localIndex.getDatabase();
        const healthCaveat =
          atMs === undefined
            ? formatConnectorHealthCaveatForIndexSearch(service, getConnectorHealth(db, service))
            : undefined;
        return {
          count: items.length,
          items: withoutAssigneeIds(items),
          offset,
          limit,
          service,
          indexedType,
          ...(healthCaveat === undefined ? {} : { connectorHealthCaveat: healthCaveat }),
        };
      }),
  });

  const traverseGraph = createTool({
    id: "traverseGraph",
    description:
      "Traverse the local relationship graph (PR/issue/repo/person edges from indexed items). Pass startRef as an item primary key (e.g. github:org/repo#42) or a graph_entity id. Use after locating an entity via searchLocalIndex when the user asks what is connected to an item.",
    execute: (inputData: unknown) =>
      Promise.try(() => {
        const q = asRecord(inputData) ?? {};
        const startRef =
          typeof q["entityId"] === "string" ? clipToolString(q["entityId"].trim()) : "";
        if (startRef === "") {
          return { error: "entityId must be a non-empty string (item id or graph entity id)" };
        }
        const opts: TraverseGraphOptions = {};
        if (typeof q["depth"] === "number" && Number.isFinite(q["depth"])) {
          opts.depth = Math.min(8, Math.max(0, Math.floor(q["depth"])));
        }
        const relationTypesRaw = q["relationTypes"];
        if (isStringArray(relationTypesRaw)) {
          opts.relationTypes = relationTypesRaw.map((x) => clipToolString(x));
        }
        return deps.localIndex.traverseGraph(startRef, opts);
      }),
  });

  return { searchLocalIndex, fetchMoreIndexResults, traverseGraph };
}

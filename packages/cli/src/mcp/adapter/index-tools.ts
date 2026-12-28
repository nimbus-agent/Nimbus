/** The read-only index tools of the MCP server, with the argument readers and search helpers they use. */

import { z } from "zod";
import { parseSearchRankedResponse } from "../../lib/search-ranked-response.ts";
import type { IpcCallable } from "../client-surface.ts";
import { connectorStatusRows } from "../connector-status-rows.ts";
import {
  type AdapterDeps,
  jsonResult,
  runTool,
  type ToolResult,
  type ToolSpec,
} from "../tool-runtime.ts";
import { clampLimit, projectRankedItems } from "./project-items.ts";

export function optString(o: Record<string, unknown>, k: string): string | undefined {
  const v = o[k];
  return typeof v === "string" ? v : undefined;
}

function optNumber(o: Record<string, unknown>, k: string): number | undefined {
  const v = o[k];
  return typeof v === "number" ? v : undefined;
}

function optBool(o: Record<string, unknown>, k: string): boolean | undefined {
  const v = o[k];
  return typeof v === "boolean" ? v : undefined;
}

/** Build index.searchRanked params, omitting undefined optionals so they don't appear in the request. */
function searchParams(opts: {
  name: string;
  itemType: string | undefined;
  service: string | undefined;
  limit: number;
  semantic: boolean;
}): Record<string, unknown> {
  const p: Record<string, unknown> = {
    name: opts.name,
    limit: opts.limit,
    semantic: opts.semantic,
    contextChunks: 0,
    // Ask for the retrieval disclosure; an older gateway ignores the flag and answers a bare array.
    envelope: true,
  };
  if (opts.itemType !== undefined) {
    p["itemType"] = opts.itemType;
  }
  if (opts.service !== undefined) {
    p["service"] = opts.service;
  }
  return p;
}

async function searchAndProject(
  client: IpcCallable,
  params: Record<string, unknown>,
): Promise<ToolResult> {
  const { items, notes } = parseSearchRankedResponse(
    await client.call<unknown>("index.searchRanked", params),
  );
  const result = jsonResult(projectRankedItems(items));
  // A SEPARATE text block, only when there is something to disclose: the rows block keeps its exact
  // shape for every caller, and a keyword-only or mid-backfill result cannot read as complete.
  if (notes.length > 0) {
    result.content.push({ type: "text", text: notes.map((n) => `note: ${n}`).join("\n") });
  }
  return result;
}

/** A browse tool pinned to one itemType (recent items, recency-ranked). */
function browseTool(itemType: string) {
  return (deps: AdapterDeps, args: Record<string, unknown>): Promise<ToolResult> =>
    runTool(deps, (c) =>
      searchAndProject(
        c,
        searchParams({
          name: "",
          itemType,
          service: optString(args, "service"),
          limit: clampLimit(optNumber(args, "limit")),
          semantic: false,
        }),
      ),
    );
}

const limitArg = z.number().int().positive().optional();
const serviceArg = z.string().optional();

/**
 * The read-only index tools. These read the local index directly and hand the caller projected
 * rows; they have never appended an egress row and have never claimed to, so they stay available on
 * a gateway too old to attribute MCP-served output (see `AGENT_TOOLS_UNSUPPORTED_MESSAGE`).
 */
export const INDEX_TOOL_SPECS: ToolSpec[] = [
  {
    name: "searchIndex",
    description:
      "Search the Nimbus local index across all connected services (Drive, GitHub, Slack, Jira, etc.). Returns ranked items. Optionally filter by service or itemType.",
    schema: {
      query: z.string(),
      service: serviceArg,
      itemType: z.string().optional(),
      limit: limitArg,
      semantic: z.boolean().optional(),
    },
    run: (deps, args) =>
      runTool(deps, (c) =>
        searchAndProject(
          c,
          searchParams({
            name: optString(args, "query") ?? "",
            itemType: optString(args, "itemType"),
            service: optString(args, "service"),
            limit: clampLimit(optNumber(args, "limit")),
            semantic: optBool(args, "semantic") !== false,
          }),
        ),
      ),
  },
  {
    name: "getConnectorStatus",
    description: "List Nimbus connector health and sync state for every configured connector.",
    schema: {},
    run: (deps) => runTool(deps, async (c) => jsonResult(await connectorStatusRows(c))),
  },
  {
    name: "getRecentIncidents",
    description:
      "List recent incidents from the local index (most recent first). Optionally filter by service.",
    schema: { limit: limitArg, service: serviceArg },
    run: browseTool("incident"),
  },
  {
    name: "getRecentPullRequests",
    description:
      "List recent pull requests from the local index (most recent first). Each item carries its state (open/closed/merged) under meta.state when the connector recorded it — filter on that; the index cannot pre-filter by PR state.",
    schema: { limit: limitArg, service: serviceArg },
    run: browseTool("pr"),
  },
  {
    name: "getRecentDeployments",
    description:
      "List recent deployments from the local index (most recent first). Optionally filter by service.",
    schema: { limit: limitArg, service: serviceArg },
    run: browseTool("deployment"),
  },
  {
    name: "getDoraMetrics",
    description:
      "Get DORA metrics (deployment frequency, lead time for changes, change failure rate, MTTR) for a configured service. `since` accepts values like '30d'.",
    schema: { service: z.string(), since: z.string().optional() },
    run: (deps, args) =>
      runTool(deps, async (c) => {
        // `service` is a required zod field, so the SDK guarantees a string before `run` is
        // reached. The `?? ""` is kept only because `run` is exported and called directly in
        // unit tests (which bypass zod); an empty string is then safely rejected by the
        // Gateway's metrics.dora handler ("service must be a string"/length check), not crashed on.
        const params: Record<string, unknown> = { service: optString(args, "service") ?? "" };
        const since = optString(args, "since");
        if (since !== undefined) {
          params["since"] = since;
        }
        return jsonResult(await c.call("metrics.dora", params));
      }),
  },
  {
    name: "findPrsNotTouching",
    description:
      "findPrsNotTouching(pathGlob, service?, limit?) — pull requests with NO indexed changed-file path matching pathGlob (a GLOB such as 'tests/**'; required). Use this, never searchIndex, when the question is which PRs do NOT touch something: it proves its substrate first and REFUSES (status 'refused' in the returned JSON) when PR file coverage is not indexed, because an unfetched PR is indistinguishable from one that never touched the path — do not fall back to searchIndex on a refusal, and do not answer the negation from a ranked search instead. When it returns rows (not a refusal), it also reports how many PRs were excluded as unverifiable; report that count to the caller. service is optional; omitting it searches every indexed forge. limit is optional (default 20, max 50).",
    schema: { pathGlob: z.string(), service: serviceArg, limit: limitArg },
    run: (deps, args) =>
      runTool(deps, async (c) => {
        const service = optString(args, "service");
        return jsonResult(
          await c.call("index.queryItems", {
            types: ["pr"],
            notTouching: optString(args, "pathGlob") ?? "",
            ...(service === undefined ? {} : { services: [service] }),
            limit: clampLimit(optNumber(args, "limit")),
          }),
        );
      }),
  },
  {
    name: "findDeploymentsWithoutIncident",
    description:
      "findDeploymentsWithoutIncident(service?, limit?) — deployments with NO outgoing correlates_with edge to a downstream incident. Use this, never searchIndex, when the question is which deployments had NO incident: it proves its substrate first and REFUSES (status 'refused' in the returned JSON) when deployment-to-incident correlation is not indexed — do not fall back to searchIndex on a refusal, and do not answer the negation from a ranked search instead. The correlation window is fixed at the time the correlation edge was written, not at query time, so there is deliberately no window argument here. service is optional; omitting it searches every indexed service. limit is optional (default 20, max 50).",
    schema: { service: serviceArg, limit: limitArg },
    run: (deps, args) =>
      runTool(deps, async (c) => {
        const service = optString(args, "service");
        return jsonResult(
          await c.call("index.queryItems", {
            types: ["deployment"],
            noDownstreamIncident: true,
            ...(service === undefined ? {} : { services: [service] }),
            limit: clampLimit(optNumber(args, "limit")),
          }),
        );
      }),
  },
  {
    name: "findPeopleWithoutReviews",
    description:
      "findPeopleWithoutReviews(sinceDays?, limit?) — people with NO outgoing reviewed edge newer than sinceDays days ago. Use this, never searchIndex, when the question is who has NOT reviewed anything: it proves its substrate first and REFUSES (status 'refused' in the returned JSON) when review activity is not indexed for the window — do not fall back to searchIndex on a refusal, and do not answer the negation from a ranked search instead. sinceDays is a whole number of days back from now (e.g. 7 for the last week); omitting it means ever. There is no service argument: a person spans services by construction, so people.list has no service dimension to filter on. limit is optional (default 20, max 50).",
    schema: { sinceDays: z.number().int().nonnegative().optional(), limit: limitArg },
    run: (deps, args) =>
      runTool(deps, async (c) => {
        const sinceDays = optNumber(args, "sinceDays");
        return jsonResult(
          await c.call("people.list", {
            notReviewed: true,
            ...(sinceDays === undefined ? {} : { sinceMs: Date.now() - sinceDays * 86_400_000 }),
            limit: clampLimit(optNumber(args, "limit")),
          }),
        );
      }),
  },
];

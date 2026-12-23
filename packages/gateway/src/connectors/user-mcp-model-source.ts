/**
 * The engine agent's owner-code tool SOURCE (I42): which `--model` servers it may list, and each
 * one's listing without the tools whose definition is not the pinned one.
 */
import type { Database } from "bun:sqlite";

import type { UserMcpAgentToolSource } from "../engine/user-mcp-agent-tools.ts";
import type { EnforcedPolicy } from "../policy/policy-gate.ts";
import { type ModelToolView, offerPinnedTools } from "./connector-writes/model-tool-pins.ts";
import type { LazyMeshToolMap } from "./lazy-mesh/tool-map.ts";
import { listPolicyGatedModelAccessibleOwnerCodeServerIds } from "./user-mcp-model-capability.ts";
import { getUserMcpConnector, USER_MCP_SERVICE_ID_PATTERN } from "./user-mcp-store.ts";

export interface OwnerCodeToolSourceDeps {
  readonly db: Database;
  readonly enforcedPolicy: () => Pick<EnforcedPolicy, "capabilitiesDisabled"> | undefined;
  /** The mesh's one router: `ext_*` lists via the extension slot, else as a user MCP server. */
  readonly listOwnerCodeServerTools: (serviceId: string) => Promise<LazyMeshToolMap | undefined>;
  readonly warn: UserMcpAgentToolSource["warn"];
  readonly now?: () => number;
}

export function createOwnerCodeToolSource(deps: OwnerCodeToolSourceDeps): UserMcpAgentToolSource {
  // A withheld tool is seen on every turn: say it once per definition while the gateway runs.
  const said = new Set<string>();
  const onWithheld = (serviceId: string, tools: readonly ModelToolView[]): void => {
    const fresh = tools.filter((t) => !said.has(`${serviceId} ${t.tool} ${t.sha256}`));
    if (fresh.length === 0) return;
    for (const t of fresh) said.add(`${serviceId} ${t.tool} ${t.sha256}`);
    deps.warn(
      { serviceId, tools: fresh.map((t) => ({ tool: t.tool, state: t.state })) },
      `user MCP tools are new or have changed; withheld from the model until approved: nimbus connector writes enable ${serviceId} --door model`,
    );
  };
  return {
    listModelAccessibleIds: () =>
      listPolicyGatedModelAccessibleOwnerCodeServerIds(deps.db, deps.enforcedPolicy()),
    listTools: async (serviceId) => {
      // An extension's code is pinned by its tree digest (I43); its definitions are not pinned here.
      if (!USER_MCP_SERVICE_ID_PATTERN.test(serviceId)) {
        return await deps.listOwnerCodeServerTools(serviceId);
      }
      const server = getUserMcpConnector(deps.db, serviceId);
      if (server === null) return undefined;
      const listing = await deps.listOwnerCodeServerTools(serviceId);
      if (listing === undefined) return undefined;
      const pinDeps = { db: deps.db, now: deps.now ?? Date.now, onWithheld };
      return offerPinnedTools(pinDeps, serviceId, server.created_at, listing);
    },
    warn: deps.warn,
  };
}

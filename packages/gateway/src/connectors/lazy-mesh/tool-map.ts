import type { MCPClient } from "@mastra/mcp";

import { CONNECTOR_SERVICE_IDS } from "../connector-catalog.ts";

export function mergeToolMapsOrThrow(
  sources: ReadonlyArray<{ map: LazyMeshToolMap; name: string }>,
): LazyMeshToolMap {
  const merged: LazyMeshToolMap = {};
  const owners: Record<string, string> = {};
  for (const { map, name } of sources) {
    for (const [key, value] of Object.entries(map)) {
      if (key in merged) {
        throw new Error(
          `MCP tool-name collision: ${key} provided by both ${owners[key]} and ${name}`,
        );
      }
      merged[key] = value;
      owners[key] = name;
    }
  }
  return merged;
}

export type LazyMeshToolMap = Record<
  string,
  { execute?: (input: unknown, context?: unknown) => Promise<unknown> }
>;

/** One user MCP server's listing. `answered`: the server gave it, rather than failing to start. */
export interface UserMcpServerListing {
  readonly tools: LazyMeshToolMap;
  readonly answered: boolean;
}

export async function listLazyMeshClientTools(
  client: MCPClient | undefined,
): Promise<LazyMeshToolMap> {
  if (client === undefined) {
    return {};
  }
  return (await client.listTools()) as LazyMeshToolMap;
}

// Service ids longest-first so a multi-underscore id (e.g. "google_drive") is matched before a
// shorter prefix ("google_*" tools must not be mis-attributed). A tool key belongs to service `s`
// when it equals `s` or starts with `s_` (the mesh names each MCP server by its service id, and
// the MCP client prefixes every tool with `<serverKey>_`).
const SERVICE_IDS_BY_LENGTH_DESC: readonly string[] = [...CONNECTOR_SERVICE_IDS].sort(
  (a, b) => b.length - a.length,
);

/**
 * The connector service id that owns a dispatcher tool key, or undefined if none matches. The
 * ownership rule for `<server>_<tool>` keys: the mesh's org-policy filter (I22) attributes a key to
 * a connector with it, and {@link resolveServerTool} will only hand a bare id a key
 * {@link meshServerForToolKey} — this rule, plus the servers policy does not govern — attributes to
 * the caller's own server, so the two can never disagree about whose tool a key is.
 *
 * Sharing the RULE is not sharing the ENFORCEMENT. The I22 filter runs over the mesh's own tool map
 * only; a session that spawns its own connector (`teamvault/connector-session.ts`) never passes
 * through it, so a path that must honour the org's connector allowlist checks it itself — the
 * connector-write transport does (`connectors/connector-write-transport.ts`).
 */
export function serviceIdForToolKey(toolKey: string): string | undefined {
  return longestOwner(SERVICE_IDS_BY_LENGTH_DESC, toolKey);
}

function longestOwner(idsByLengthDesc: readonly string[], toolKey: string): string | undefined {
  for (const id of idsByLengthDesc) {
    if (toolKey === id || toolKey.startsWith(`${id}_`)) return id;
  }
  return undefined;
}

/**
 * First-party MCP servers the mesh spawns under their own service id that are NOT catalog
 * connectors: gateway syncables whose tools are not governed by the org-policy connector allowlist
 * (I22), so {@link serviceIdForToolKey} — the policy attribution — must keep leaving them unowned.
 * A test proves none is prefix-related to a catalog id, so the two rules never disagree.
 */
export const MESH_ONLY_SERVER_IDS = ["obsidian"] as const;

const MESH_ONLY_IDS_BY_LENGTH_DESC: readonly string[] = [...MESH_ONLY_SERVER_IDS].sort(
  (a, b) => b.length - a.length,
);

/**
 * The first-party mesh server that lists a dispatcher tool key: {@link serviceIdForToolKey}, or else
 * a {@link MESH_ONLY_SERVER_IDS} server. The ownership rule {@link resolveServerTool} applies — wider
 * than the policy attribution only by servers the policy does not govern.
 */
export function meshServerForToolKey(toolKey: string): string | undefined {
  return serviceIdForToolKey(toolKey) ?? longestOwner(MESH_ONLY_IDS_BY_LENGTH_DESC, toolKey);
}

/**
 * The key `@mastra/mcp`'s `MCPClient.listTools()` files a server's tool under: `<server>_<tool>`.
 * Both halves are used verbatim — `listToolsWithErrors` builds it as `` `${serverName}_${toolName}` ``
 * with no normalisation of either — and `serverName` is the key the server was given in
 * `new MCPClient({ servers })`, which every first-party spawner sets to the connector's service id.
 * A server name may itself contain `_` (`github_actions`), so a key cannot be split back into its
 * two halves; that is why the ownership check in {@link resolveServerTool} exists.
 */
export function mcpClientToolKey(serverName: string, toolName: string): string {
  return `${serverName}_${toolName}`;
}

/**
 * Find the tool a caller names by `toolId` in a map keyed the way `MCPClient.listTools()` keys it,
 * for a caller talking to the connector server `serverName`. The gateway names a connector tool by
 * its own MCP name (`snowflake_list`, `github_pr_list`), but a real session lists it as
 * `snowflake_snowflake_list`, so a verbatim lookup found nothing outside a test fake.
 *
 * 1. The exact key, as before: a caller already holding a `<server>_<tool>` key, or a map keyed by
 *    bare ids (a test fake, an e2e sink), is answered verbatim.
 * 2. Otherwise `<serverName>_<toolId>`, the bare tool on the caller's OWN server, and only when
 *    {@link meshServerForToolKey} attributes that key to `serverName`. One server name can extend
 *    another — the github spawner registers `github` and `github_actions` in one client — so
 *    `github_` + `actions_gha_run_trigger` spells github_actions' `gha_run_trigger`; the ownership
 *    check refuses that rather than hand a bare id another server's tool. It also confines this
 *    step to first-party mesh servers (catalog connectors plus {@link MESH_ONLY_SERVER_IDS}), the
 *    only names the rule knows.
 *
 * Step 2 makes no new TOOL reachable: every key it can return could already be named exactly, and
 * it only ever returns a tool whose MCP name IS `toolId`. It does give that tool a SECOND spelling,
 * which is why it is for the ids the gateway's own code holds (its write registry, its list tools,
 * the KB and chat-post ids its gates name) and never for an id an authorization was granted on: the
 * federated invoke path looks a peer's id up with {@link listedTool} instead. Stated bound: a
 * first-party tool whose own name began with a longer sibling server's suffix (`github` registering
 * `actions_x`) would be filed under the same key as that sibling's tool by MCPClient itself; no
 * connector does, and the integration test pins the real key sets.
 *
 * Step 2's ownership check is recorded under I22 in docs/SECURITY-INVARIANTS.md. The connector-write
 * transport checks the org policy's connector allowlist on the service it is ASKED for, and its
 * session's tool map is not policy-filtered, so on that path this check is the only thing that
 * stops a bare id from running a sibling server's tool the policy blocks.
 */
export function resolveServerTool<T>(
  tools: Readonly<Record<string, T>>,
  serverName: string,
  toolId: string,
): T | undefined {
  const exact = ownEntry(tools, toolId);
  if (exact !== undefined) return exact;
  const key = mcpClientToolKey(serverName, toolId);
  if (meshServerForToolKey(key) !== serverName) return undefined;
  return ownEntry(tools, key);
}

/**
 * The tool listed under exactly `key`, never resolved from a bare id. For an id an authorization was
 * granted ON: a federated peer's invoke is checked against the owner's grant, its revocation and
 * the quorum rule by the very string it names, so that string has to be the ONE key that runs.
 * {@link resolveServerTool} would let a second spelling (`snowflake_list` beside the listed
 * `snowflake_snowflake_list`) run the same tool under a grant made for the other one, and would make
 * a bare id the I26 write predicate does not know about runnable where only its listed key was.
 */
export function listedTool<T>(tools: Readonly<Record<string, T>>, key: string): T | undefined {
  return ownEntry(tools, key);
}

/** `tools[key]` for an OWN key only — a prototype member (`constructor`, `toString`) is no tool. */
function ownEntry<T>(tools: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(tools, key) ? tools[key] : undefined;
}

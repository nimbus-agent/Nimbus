/**
 * `connector.userMcpTools` / `connector.userMcpCall` — list ONE owner-registered user MCP server's
 * tools, and call one of them. Both are CLI-only (LAN-forbidden in `ipc/lan-rpc.ts`, absent from
 * the Tauri allowlist).
 *
 * The call goes through a DISPATCHING `ToolExecutor` (built in `ipc/server/dispatchers.ts` for this
 * method only), never through the mesh directly: that executor's `gate()` is what writes the audit
 * row and the I29 egress row and, because the action type's service is `mcp_*`, asks the LOCAL
 * owner (I42). An unknown tool is refused HERE, before the executor is reached, so a typo never
 * raises a consent prompt for a tool that does not exist.
 */
import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  classifyModelTools,
  listModelPins,
} from "../../connectors/connector-writes/model-tool-pins.ts";
import {
  isReservedExtensionToolName,
  RESERVED_EXTENSION_TOOL_PREFIX,
} from "../../connectors/lazy-mesh/extension-slot.ts";
import type { LazyConnectorMesh } from "../../connectors/lazy-mesh/index.ts";
import type { LazyMeshToolMap } from "../../connectors/lazy-mesh/tool-map.ts";
import { normalizeOwnerCodeServerServiceId } from "../../connectors/owner-code-server.ts";
import {
  getUserMcpConnector,
  USER_MCP_SERVICE_ID_PATTERN,
} from "../../connectors/user-mcp-store.ts";
import type { ToolExecutor } from "../../engine/executor.ts";
import type { ActionResult } from "../../engine/types.ts";
import { ExtensionRunGrantError } from "../../extensions/run-grant-error.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";

export interface UserMcpToolListing {
  name: string;
  description: string;
  inputSchema: unknown;
  /** Present when the model is not offered the tool: `new` since the server was pinned, or `changed`. */
  withheldFromModel?: "new" | "changed";
}

/** The tools of a `--model` user MCP server the model is not offered now (I42). Reads only. */
function withheldTools(
  db: Database | undefined,
  serviceId: string,
  tools: LazyMeshToolMap,
): Map<string, "new" | "changed"> {
  const out = new Map<string, "new" | "changed">();
  if (db === undefined || !USER_MCP_SERVICE_ID_PATTERN.test(serviceId)) return out;
  if (getUserMcpConnector(db, serviceId)?.model_access !== 1) return out;
  for (const v of classifyModelTools(listModelPins(db, serviceId), serviceId, tools)) {
    if (v.state === "new" || v.state === "changed") out.set(v.tool, v.state);
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** A zod schema (v4 carries `_zod`; a v3 schema from another copy carries `_def`). */
function looksLikeZodSchema(v: unknown): v is z.ZodType {
  return typeof v === "object" && v !== null && ("_zod" in v || "_def" in v);
}

function renderInputSchema(schema: unknown): unknown {
  if (looksLikeZodSchema(schema)) {
    try {
      return z.toJSONSchema(schema);
    } catch {
      return null;
    }
  }
  return isPlainObject(schema) ? schema : null;
}

function requireMesh(mesh: LazyConnectorMesh | undefined, method: string): LazyConnectorMesh {
  if (mesh === undefined) {
    throw new ConnectorRpcError(-32603, `${method} requires the connector mesh`);
  }
  return mesh;
}

/**
 * Resolves the id and lists ITS slot only; refuses an id that is neither a registered user MCP
 * server nor an approved extension. A pre-spawn extension refusal keeps its code and never
 * reaches the executor.
 */
async function listRegisteredTools(
  mesh: LazyConnectorMesh,
  rec: Record<string, unknown> | undefined,
): Promise<{ serviceId: string; tools: LazyMeshToolMap }> {
  const raw = typeof rec?.["serviceId"] === "string" ? rec["serviceId"] : "";
  const serviceId = normalizeOwnerCodeServerServiceId(raw);
  let tools: LazyMeshToolMap | undefined;
  if (serviceId !== null) {
    try {
      tools = await mesh.listOwnerCodeServerTools(serviceId);
    } catch (e) {
      if (e instanceof ExtensionRunGrantError) {
        throw new ConnectorRpcError(-32602, e.message);
      }
      throw e;
    }
  }
  if (serviceId === null || tools === undefined) {
    throw new ConnectorRpcError(
      -32602,
      `ERR_USER_MCP_NOT_REGISTERED: no user MCP server or approved extension is registered as ${JSON.stringify(raw)} (register a server with nimbus connector add --mcp, or approve an extension with nimbus extension approve <id>)`,
    );
  }
  return { serviceId, tools };
}

export async function handleConnectorUserMcpTools(
  mesh: LazyConnectorMesh | undefined,
  rec: Record<string, unknown> | undefined,
  db?: Database,
): Promise<{ serviceId: string; tools: UserMcpToolListing[] }> {
  const { serviceId, tools } = await listRegisteredTools(
    requireMesh(mesh, "connector.userMcpTools"),
    rec,
  );
  const prefix = `${serviceId}_`;
  const withheld = withheldTools(db, serviceId, tools);
  const listing: UserMcpToolListing[] = Object.entries(tools)
    .filter(([key]) => key.startsWith(prefix))
    .map(([key, tool]) => {
      const t: Record<string, unknown> = tool;
      const name = key.slice(prefix.length);
      const withheldFromModel = withheld.get(name);
      return {
        name,
        description: typeof t["description"] === "string" ? t["description"] : "",
        inputSchema: renderInputSchema(t["inputSchema"]),
        ...(withheldFromModel === undefined ? {} : { withheldFromModel }),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  return { serviceId, tools: listing };
}

export async function handleConnectorUserMcpCall(
  mesh: LazyConnectorMesh | undefined,
  executor: ToolExecutor | undefined,
  rec: Record<string, unknown> | undefined,
): Promise<ActionResult> {
  const tool = rec?.["tool"];
  if (typeof tool !== "string" || tool === "") {
    throw new ConnectorRpcError(-32602, "connector.userMcpCall requires a non-empty tool name");
  }
  if (isReservedExtensionToolName(tool)) {
    throw new ConnectorRpcError(
      -32602,
      `ERR_EXTENSION_RESERVED_TOOL: tool names starting "${RESERVED_EXTENSION_TOOL_PREFIX}" are reserved for the gateway`,
    );
  }
  const rawInput = rec?.["input"] === undefined ? {} : rec["input"];
  if (!isPlainObject(rawInput)) {
    throw new ConnectorRpcError(-32602, "connector.userMcpCall input must be a JSON object");
  }
  const { serviceId, tools } = await listRegisteredTools(
    requireMesh(mesh, "connector.userMcpCall"),
    rec,
  );
  const mcpToolId = `${serviceId}_${tool}`;
  if (!Object.hasOwn(tools, mcpToolId)) {
    throw new ConnectorRpcError(
      -32602,
      `ERR_USER_MCP_UNKNOWN_TOOL: ${serviceId} has no tool ${JSON.stringify(tool)}`,
    );
  }
  if (executor === undefined) {
    throw new ConnectorRpcError(-32603, "connector.userMcpCall requires a userMcpExecutor");
  }
  return executor.execute({
    type: `${serviceId}.${tool}`,
    payload: { mcpToolId, input: rawInput },
  });
}

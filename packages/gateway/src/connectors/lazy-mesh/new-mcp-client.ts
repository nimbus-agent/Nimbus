import { MCPClient } from "@mastra/mcp";
import type { ServerSpec } from "./slot.ts";

export function newMcpClient(id: string, servers: Record<string, ServerSpec>): MCPClient {
  return new MCPClient({ id, servers });
}

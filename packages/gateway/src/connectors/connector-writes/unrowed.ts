/**
 * Write tools the installed connectors package registers that have NO row yet, so nothing in the
 * gateway can ask for their approval. Until a row lands they are unreachable: the mesh drops them
 * from every tool map, the dispatcher refuses them, and the federated invoke gate counts them as
 * writes (I26). Adding a tool's row means deleting its id here; a test fails if both name it.
 */
export const UNROWED_WRITE_TOOL_IDS: ReadonlySet<string> = new Set([
  "monday_comment_add",
  "monday_item_assign",
  "monday_item_create",
  "monday_item_status_set",
  "monday_item_update",
]);

/**
 * Whether `toolKey` names an unrowed write of the first-party server: the bare id, or the key the
 * mesh files it under (`monday_<id>`). An owner's own `mcp_*` tool of the same name is not one.
 */
export function namesUnrowedWrite(toolKey: string): boolean {
  return (
    UNROWED_WRITE_TOOL_IDS.has(toolKey) ||
    UNROWED_WRITE_TOOL_IDS.has(toolKey.replace(/^monday_/, ""))
  );
}

/** The dispatcher's refusal: a mesh that still lists such a tool cannot run it. */
export function assertNotUnrowedWrite(resolvedKey: string): void {
  if (!namesUnrowedWrite(resolvedKey)) return;
  throw new Error(`ERR_WRITE_TOOL_WITHOUT_ROW: ${JSON.stringify(resolvedKey)} is not offered yet`);
}

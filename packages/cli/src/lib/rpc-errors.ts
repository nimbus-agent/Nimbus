/** JSON-RPC -32601: the gateway does not serve the method (an older binary). */
export function isMethodNotFound(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && e.code === -32601;
}

/** Whether a reply says that the owner refused. */
export function isRejectedReply(r: unknown): boolean {
  return typeof r === "object" && r !== null && "status" in r && r.status === "rejected";
}

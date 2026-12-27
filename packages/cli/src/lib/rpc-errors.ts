/** JSON-RPC -32601: the gateway does not serve the method (an older binary). */
export function isMethodNotFound(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && e.code === -32601;
}

/** How a sync cursor is stored: its prefix, then the JSON as base64url. */
export function prefixedJson(prefix: string, payload: unknown): string {
  return prefix + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

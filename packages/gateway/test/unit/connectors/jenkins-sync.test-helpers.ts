export const ENSURE_MCP = { ensureJenkinsMcpRunning: async (): Promise<void> => {} };
export const CURSOR_PREFIX = "nimbus-jnk1:";
export const BASE_URL = "https://jenkins.example.com";

export const JOBS_LIST_RE = /^https:\/\/jenkins\.example\.com\/api\/json\?tree=/;

export const BUILDS_LIST_RE_BUILD_A =
  /^https:\/\/jenkins\.example\.com\/job\/team\/job\/build-a\/api\/json\?tree=/;
export const BUILDS_LIST_RE_BUILD_B =
  /^https:\/\/jenkins\.example\.com\/job\/team\/job\/build-b\/api\/json\?tree=/;

export function encodeCursor(payload: unknown): string {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCursorJson(c: string): unknown {
  return JSON.parse(Buffer.from(c.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"));
}

export const ENSURE_MCP = { ensureBitbucketMcpRunning: async (): Promise<void> => {} };
export const CURSOR_PREFIX = "nimbus-bbkt1:";

export const WORKSPACE_RE =
  /^https:\/\/api\.bitbucket\.org\/2\.0\/repositories\?[^/]*role=member[^/]*$/;
export const PR_LIST_RE_ANY =
  /^https:\/\/api\.bitbucket\.org\/2\.0\/repositories\/[^/]+\/[^/]+\/pullrequests\?/;

export function encodeCursor(payload: unknown): string {
  return CURSOR_PREFIX + Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function authHeaderForUserPass(user: string, pass: string): string {
  const creds = `${user}:${pass}`;
  return `Basic ${Buffer.from(creds, "utf8").toString("base64")}`;
}

/** A cursor whose snapshot was attempted just now: a sync makes only the incremental request(s). */
export function freshSnapCursor(since: string): string {
  return `nimbus-lnr1:${Buffer.from(JSON.stringify({ since, snapAt: Date.now(), projAt: Date.now() }), "utf8").toString("base64url")}`;
}

/** Build a minimal valid single-page GraphQL response */
export function makeLinearResponse(
  nodes: unknown[],
  pageInfo: { hasNextPage: boolean; endCursor: string | null } = {
    hasNextPage: false,
    endCursor: null,
  },
): string {
  return JSON.stringify({
    data: {
      issues: {
        nodes,
        pageInfo,
      },
    },
  });
}

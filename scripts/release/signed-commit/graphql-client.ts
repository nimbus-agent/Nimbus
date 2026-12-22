/** The GraphQL calls to GitHub: transport, response shape and error handling. The token stays in the client. */

import { isRecord } from "./records.ts";

const GITHUB_GRAPHQL_ENDPOINT = "https://api.github.com/graphql";

export interface GraphQLError {
  readonly message: string;
  readonly type?: string;
}

export interface GraphQLResponse {
  readonly data?: unknown;
  readonly errors?: readonly GraphQLError[];
}

export interface GraphQLClient {
  request(query: string, variables: Record<string, unknown>): Promise<GraphQLResponse>;
}

// ---------------------------------------------------------------------------
// Network
// ---------------------------------------------------------------------------

function parseGraphQLResponse(raw: unknown): GraphQLResponse {
  if (!isRecord(raw)) throw new Error("GitHub GraphQL: response was not a JSON object");
  const rawErrors = raw["errors"];
  const errors = Array.isArray(rawErrors)
    ? rawErrors.map((e): GraphQLError => {
        const rec = isRecord(e) ? e : {};
        const message = rec["message"];
        const type = rec["type"];
        return {
          message: typeof message === "string" ? message : JSON.stringify(e),
          ...(typeof type === "string" ? { type } : {}),
        };
      })
    : undefined;
  return { data: raw["data"], ...(errors !== undefined ? { errors } : {}) };
}

export function createGraphQLClient(opts: {
  token: string;
  fetchFn?: typeof fetch;
  endpoint?: string;
}): GraphQLClient {
  const f = opts.fetchFn ?? fetch;
  const endpoint = opts.endpoint ?? GITHUB_GRAPHQL_ENDPOINT;
  return {
    async request(query, variables) {
      const res = await f(endpoint, {
        method: "POST",
        headers: {
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "x-github-api-version": "2022-11-28",
          authorization: `Bearer ${opts.token}`,
        },
        body: JSON.stringify({ query, variables }),
      });
      if (!res.ok) {
        throw new Error(
          `GitHub GraphQL: HTTP ${String(res.status)} — ${(await res.text()).slice(0, 300)}`,
        );
      }
      return parseGraphQLResponse((await res.json()) as unknown);
    },
  };
}

export function throwOnErrors(res: GraphQLResponse, label: string): void {
  const errors = res.errors ?? [];
  if (errors.length > 0) throw new Error(`${label}: ${errors.map((e) => e.message).join("; ")}`);
}

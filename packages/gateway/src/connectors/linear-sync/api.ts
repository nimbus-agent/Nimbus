// The Linear GraphQL request and the refusal of a response that carries no usable data.

import type { SyncContext } from "../../sync/types.ts";

const LINEAR_GQL = "https://api.linear.app/graphql";

type SyncPage = {
  issues: {
    nodes: ReadonlyArray<Record<string, unknown>>;
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
  };
};

type GqlEnvelope = {
  data?: unknown;
  errors?: ReadonlyArray<{ message: string }>;
};

export async function linearPost(
  apiKey: string,
  body: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; json: GqlEnvelope | null; text: string }> {
  const res = await fetch(LINEAR_GQL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: apiKey,
    },
    body,
    ...(signal === undefined ? {} : { signal }),
  });
  const text = await res.text();
  let json: GqlEnvelope | null = null;
  try {
    json = JSON.parse(text) as GqlEnvelope;
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, json, text };
}

export function linearRequireIssuesData(
  ctx: SyncContext,
  res: { ok: boolean; status: number; json: GqlEnvelope | null; text: string },
): SyncPage {
  return linearRequireData(ctx, res) as SyncPage;
}

export function linearRequireData(
  ctx: SyncContext,
  res: { ok: boolean; status: number; json: GqlEnvelope | null; text: string },
): unknown {
  if (res.status === 429) {
    ctx.rateLimiter.penalise("linear", 60_000);
    throw new Error("Linear sync: rate limited");
  }
  if (!res.ok || res.json === null) {
    throw new Error(`Linear sync HTTP ${String(res.status)}: ${res.text.slice(0, 200)}`);
  }
  const env = res.json;
  if (env.errors !== undefined && env.errors.length > 0) {
    const msg = env.errors.map((e) => e.message).join("; ");
    throw new Error(`Linear sync: ${msg.slice(0, 200)}`);
  }
  const data = env.data;
  if (data === undefined) {
    throw new Error("Linear sync: missing data");
  }
  return data;
}

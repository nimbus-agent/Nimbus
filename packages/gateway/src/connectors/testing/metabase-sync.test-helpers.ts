export const NO_OP_OPTIONS = { ensureMetabaseMcpRunning: async (): Promise<void> => {} };

/** Minimal valid dashboard fixture. */
export const FULL_DASHBOARD = {
  id: 1,
  name: "Sales Overview",
  description: "Top-level sales KPIs",
  collection_id: 10,
  creator_id: 42,
  created_at: "2026-05-01T10:00:00.000Z",
  updated_at: "2026-06-01T12:00:00.000Z",
  archived: false,
  dashcards: [{ id: 100 }, { id: 101 }],
};

/** Build a URL→response map used by the multi-endpoint fetch stub. */
type FakeResponses = Record<string, { status: number; body: string }>;

export function makeFetchStub(responses: FakeResponses): typeof fetch {
  return (async (input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    for (const [pattern, resp] of Object.entries(responses)) {
      if (url.includes(pattern)) {
        return new Response(resp.body, { status: resp.status });
      }
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;
}

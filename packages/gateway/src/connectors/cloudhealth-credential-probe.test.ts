import { describe, expect, test } from "bun:test";
import { cloudhealthProbe } from "./cloudhealth-credential-probe.ts";
import { runCredentialProbe } from "./credential-probe.ts";

type Seen = { url: string; init: RequestInit | undefined };
function fetcher(res: () => Response) {
  const seen: Seen[] = [];
  return {
    seen,
    fetch: async (url: string, init?: RequestInit) => {
      seen.push({ url, init });
      return res();
    },
  };
}

describe("cloudhealthProbe (Phase 8 S5a-4)", () => {
  test("a JSON object from /olap_reports with the Bearer key is valid", async () => {
    const f = fetcher(() => new Response(JSON.stringify({ links: {} }), { status: 200 }));
    expect(await cloudhealthProbe({ api_key: "k-123" }, f.fetch)).toEqual({ kind: "valid" });
    expect(f.seen[0]?.url).toBe("https://chapi.cloudhealthtech.com/olap_reports");
    const headers = (f.seen[0]?.init?.headers ?? {}) as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer k-123");
    expect(f.seen[0]?.init?.redirect).toBe("manual");
  });

  test("401/403 are rejected; a non-object body, 5xx or a thrown fetch are unconfirmed", async () => {
    expect(
      await cloudhealthProbe(
        { api_key: "k" },
        fetcher(() => new Response("", { status: 401 })).fetch,
      ),
    ).toEqual({ kind: "rejected", httpStatus: 401 });
    expect(
      await cloudhealthProbe(
        { api_key: "k" },
        fetcher(() => new Response("", { status: 403 })).fetch,
      ),
    ).toEqual({ kind: "rejected", httpStatus: 403 });
    expect(
      await cloudhealthProbe(
        { api_key: "k" },
        fetcher(() => new Response("<html>", { status: 200 })).fetch,
      ),
    ).toEqual({ kind: "unconfirmed" });
    expect(
      await cloudhealthProbe(
        { api_key: "k" },
        fetcher(() => new Response("[]", { status: 200 })).fetch,
      ),
    ).toEqual({ kind: "unconfirmed" });
    expect(
      await cloudhealthProbe(
        { api_key: "k" },
        fetcher(() => new Response("", { status: 503 })).fetch,
      ),
    ).toEqual({ kind: "unconfirmed" });
    const boom = async (): Promise<Response> => {
      throw new Error("down");
    };
    expect(await cloudhealthProbe({ api_key: "k" }, boom)).toEqual({ kind: "unconfirmed" });
  });

  test("a redirect off the API origin is never followed", async () => {
    const f = fetcher(
      () => new Response("", { status: 302, headers: { location: "https://evil.example/x" } }),
    );
    expect(await cloudhealthProbe({ api_key: "k" }, f.fetch)).toEqual({ kind: "unconfirmed" });
    expect(f.seen).toHaveLength(1);
  });

  test("registered as a full probe", async () => {
    const f = fetcher(() => new Response("{}", { status: 200 }));
    expect(await runCredentialProbe("cloudhealth", { api_key: "k" }, f.fetch)).toEqual({
      kind: "valid",
    });
  });
});

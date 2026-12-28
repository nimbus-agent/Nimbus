import { describe, expect, test } from "bun:test";

import { RateLimitError, UnauthenticatedError } from "../sync/types.ts";
import {
  githubRepoFileFetcher,
  githubRepoProbe,
  gitlabRepoFileFetcher,
  gitlabRepoProbe,
} from "./repo-file-fetchers.ts";

type Reply = {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
  redirectTo?: string;
};

function stub(replies: Record<string, Reply>) {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    seen.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const r = replies[url] ?? { status: 404 };
    if (r.redirectTo !== undefined) {
      return new Response(null, { status: 302, headers: { location: r.redirectTo } });
    }
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), {
      status: r.status,
      headers: r.headers ?? {},
    });
  };
  return { impl: impl as typeof fetch, seen };
}

const b64 = (s: string | Uint8Array) => Buffer.from(s).toString("base64");
const GH = "https://api.github.com";

describe("githubRepoFileFetcher", () => {
  const url = (p: string) => `${GH}/repos/acme/pay/contents/${p}`;
  const make = (replies: Record<string, Reply>) => {
    const s = stub(replies);
    return {
      s,
      f: githubRepoFileFetcher({
        restRoot: GH,
        pat: "tok",
        fetchImpl: s.impl,
        rateLimitCheck: () => {},
      }),
    };
  };

  test("found: decodes the base64 content from the default branch (no ref)", async () => {
    const { s, f } = make({
      [url("CODEOWNERS")]: {
        status: 200,
        body: { type: "file", size: 9, encoding: "base64", content: b64("* @acme/x") },
      },
    });
    expect(await f("acme/pay", "CODEOWNERS")).toEqual({
      kind: "found",
      content: "* @acme/x",
      sizeBytes: 9,
    });
    expect(s.seen[0]?.url).toBe(url("CODEOWNERS"));
    expect(s.seen[0]?.headers["Authorization"]).toBe("Bearer tok");
  });

  test("404 is missing", async () => {
    expect(await make({}).f("acme/pay", "CODEOWNERS")).toEqual({ kind: "missing" });
  });

  test("over the cap by size, without decoding", async () => {
    const { f } = make({
      [url("catalog-info.yaml")]: {
        status: 200,
        body: { type: "file", size: 70_000, encoding: "base64", content: "!!!not base64" },
      },
    });
    expect(await f("acme/pay", "catalog-info.yaml")).toEqual({
      kind: "over_cap",
      sizeBytes: 70_000,
    });
  });

  test("a directory or invalid UTF-8 is an error", async () => {
    const { f } = make({
      [url("docs/CODEOWNERS")]: { status: 200, body: [{ name: "x" }] },
      [url("CODEOWNERS")]: {
        status: 200,
        body: {
          type: "file",
          size: 2,
          encoding: "base64",
          content: b64(new Uint8Array([0xff, 0xfe])),
        },
      },
    });
    expect((await f("acme/pay", "docs/CODEOWNERS")).kind).toBe("error");
    expect((await f("acme/pay", "CODEOWNERS")).kind).toBe("error");
  });

  test("401 is UnauthenticatedError", async () => {
    await expect(
      make({ [url("CODEOWNERS")]: { status: 401 } }).f("acme/pay", "CODEOWNERS"),
    ).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  test("the rate-limit check sees every response", async () => {
    const s = stub({ [url("CODEOWNERS")]: { status: 403 } });
    const f = githubRepoFileFetcher({
      restRoot: GH,
      pat: "tok",
      fetchImpl: s.impl,
      rateLimitCheck: () => {
        throw new RateLimitError(new Date(0));
      },
    });
    await expect(f("acme/pay", "CODEOWNERS")).rejects.toBeInstanceOf(RateLimitError);
  });

  test("a cross-origin redirect is not followed", async () => {
    const { f } = make({
      [url("CODEOWNERS")]: { status: 302, redirectTo: "https://evil.example/x" },
    });
    expect((await f("acme/pay", "CODEOWNERS")).kind).toBe("error");
  });
});

describe("gitlabRepoFileFetcher", () => {
  const API = "https://gitlab.com/api/v4";
  const url = (p: string) =>
    `${API}/projects/g%2Fpay/repository/files/${encodeURIComponent(p).replaceAll(".", "%2E")}?ref=HEAD`;
  const make = (replies: Record<string, Reply>) => {
    const s = stub(replies);
    return { s, f: gitlabRepoFileFetcher({ apiBase: API, pat: "tok", fetchImpl: s.impl }) };
  };

  test("found at HEAD with the private token", async () => {
    const { s, f } = make({
      [url(".gitlab/CODEOWNERS")]: {
        status: 200,
        body: { size: 5, encoding: "base64", content: b64("* @g1") },
      },
    });
    expect(await f("g/pay", ".gitlab/CODEOWNERS")).toEqual({
      kind: "found",
      content: "* @g1",
      sizeBytes: 5,
    });
    expect(s.seen[0]?.headers["PRIVATE-TOKEN"]).toBe("tok");
  });

  test("404 missing; 401 and 403 are an unauthorized error row, never a throw", async () => {
    const { f } = make({
      [url("docs/CODEOWNERS")]: { status: 401 },
      [url("catalog-info.yml")]: { status: 403 },
    });
    expect(await f("g/pay", "CODEOWNERS")).toEqual({ kind: "missing" });
    expect(await f("g/pay", "docs/CODEOWNERS")).toEqual({ kind: "error", detail: "unauthorized" });
    expect(await f("g/pay", "catalog-info.yml")).toEqual({ kind: "error", detail: "unauthorized" });
  });

  test("429 is a RateLimitError", async () => {
    await expect(
      make({ [url("CODEOWNERS")]: { status: 429, headers: { "retry-after": "30" } } }).f(
        "g/pay",
        "CODEOWNERS",
      ),
    ).rejects.toBeInstanceOf(RateLimitError);
  });

  test("over the cap by size", async () => {
    const { f } = make({
      [url("catalog-info.yaml")]: {
        status: 200,
        body: { size: 99_999, encoding: "base64", content: "" },
      },
    });
    expect(await f("g/pay", "catalog-info.yaml")).toEqual({ kind: "over_cap", sizeBytes: 99_999 });
  });
});

describe("repository probes and binary content", () => {
  test("github probe: 404 is not_found, 200 is ok", async () => {
    const s = stub({ "https://api.github.com/repos/acme/pay": { status: 200, body: { id: 1 } } });
    const probe = githubRepoProbe({
      restRoot: GH,
      pat: "tok",
      fetchImpl: s.impl,
      rateLimitCheck: () => {},
    });
    expect(await probe("acme/pay")).toBe("ok");
    expect(await probe("acme/gone")).toBe("not_found");
  });

  test("gitlab probe: 404 is not_found, 200 is ok", async () => {
    const API = "https://gitlab.com/api/v4";
    const s = stub({ [`${API}/projects/g%2Fpay`]: { status: 200, body: { id: 1 } } });
    const probe = gitlabRepoProbe({ apiBase: API, pat: "tok", fetchImpl: s.impl });
    expect(await probe("g/pay")).toBe("ok");
    expect(await probe("g/gone")).toBe("not_found");
  });

  test("content with a NUL byte is an error, not text", async () => {
    const s = stub({
      [`${GH}/repos/acme/pay/contents/CODEOWNERS`]: {
        status: 200,
        body: {
          type: "file",
          size: 3,
          encoding: "base64",
          content: b64(`a${String.fromCharCode(0)}b`),
        },
      },
    });
    const f = githubRepoFileFetcher({
      restRoot: GH,
      pat: "tok",
      fetchImpl: s.impl,
      rateLimitCheck: () => {},
    });
    expect(await f("acme/pay", "CODEOWNERS")).toEqual({ kind: "error", detail: "binary content" });
  });
});

describe("a probe that cannot tell (review fix)", () => {
  const API = "https://gitlab.com/api/v4";
  const failing = async (): Promise<Response> => {
    throw new Error("network down");
  };
  const status503 = async (): Promise<Response> => new Response("busy", { status: 503 });

  test("github: a failed request or an unexpected status is unknown, never ok", async () => {
    for (const fetchImpl of [failing, status503]) {
      const probe = githubRepoProbe({
        restRoot: GH,
        pat: "tok",
        fetchImpl,
        rateLimitCheck: () => {},
      });
      expect(await probe("acme/pay")).toBe("unknown");
    }
  });

  test("gitlab: a failed request or an unexpected status is unknown, never ok", async () => {
    for (const fetchImpl of [failing, status503]) {
      const probe = gitlabRepoProbe({ apiBase: API, pat: "tok", fetchImpl });
      expect(await probe("g/pay")).toBe("unknown");
    }
  });
});

describe("an answer that is not a readable file", () => {
  const API = "https://gitlab.com/api/v4";
  const github = (respond: () => Response | Promise<Response>) =>
    githubRepoFileFetcher({
      restRoot: GH,
      pat: "tok",
      fetchImpl: async () => respond(),
      rateLimitCheck: () => {},
    });
  const gitlab = (respond: () => Response | Promise<Response>) =>
    gitlabRepoFileFetcher({ apiBase: API, pat: "tok", fetchImpl: async () => respond() });

  test("no usable size: the content is not decoded", async () => {
    for (const size of [undefined, "9", -1]) {
      const body = { type: "file", size, encoding: "base64", content: b64("* @acme/x") };
      expect(await github(() => Response.json(body))("acme/pay", "CODEOWNERS")).toEqual({
        kind: "error",
        detail: "no size",
      });
    }
  });

  test("an encoding other than base64 is not read as content", async () => {
    const body = { type: "file", size: 9, encoding: "none", content: "" };
    expect(await github(() => Response.json(body))("acme/pay", "CODEOWNERS")).toEqual({
      kind: "error",
      detail: "unexpected encoding",
    });
  });

  test("a 200 that is not JSON is an error, not an empty file", async () => {
    const f = gitlab(() => new Response("<html>sign in</html>", { status: 200 }));
    expect(await f("g/pay", "CODEOWNERS")).toEqual({ kind: "error", detail: "not a file" });
  });

  test("a failed request is reported without the address it was sent to", async () => {
    const f = gitlab(() => {
      throw new Error("getaddrinfo ENOTFOUND gitlab.internal.example");
    });
    expect(await f("g/pay", "CODEOWNERS")).toEqual({ kind: "error", detail: "request failed" });
  });

  test("a server error names its status", async () => {
    const f = gitlab(() => new Response("busy", { status: 503 }));
    expect(await f("g/pay", "CODEOWNERS")).toEqual({ kind: "error", detail: "HTTP 503" });
  });

  test("gitlab probe: 429 is a RateLimitError, so no repository is recorded as unreachable", async () => {
    const probe = gitlabRepoProbe({
      apiBase: API,
      pat: "tok",
      fetchImpl: async () => new Response("", { status: 429, headers: { "retry-after": "30" } }),
    });
    await expect(probe("g/pay")).rejects.toBeInstanceOf(RateLimitError);
  });
});

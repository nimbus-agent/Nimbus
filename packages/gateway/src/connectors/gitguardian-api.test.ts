import { describe, expect, test } from "bun:test";

import {
  cursorFromLink,
  gitguardianGet,
  incidentsUrl,
  occurrencesUrl,
  pathOf,
} from "./gitguardian-api.ts";
import {
  expectAcquireBeforeEachFetch,
  harness,
  KEY,
  ordered,
  ROOT,
  recordingFetch,
} from "./gitguardian-sync-test-helpers.ts";

const KEYED = { "gitguardian.api_key": KEY };

const REQ = `${ROOT}/incidents/secrets?ordering=-date&per_page=100`;
const next = (target: string): string => `<${target}>; rel="next"`;

describe("gitguardian request URLs", () => {
  test("the incident page: newest first, 100 per page, no status filter", () => {
    const u = new URL(incidentsUrl(ROOT, null));
    expect(u.origin + u.pathname).toBe(`${ROOT}/incidents/secrets`);
    expect(u.searchParams.get("ordering")).toBe("-date");
    expect(u.searchParams.get("per_page")).toBe("100");
    expect(u.searchParams.has("status")).toBe(false);
    expect(u.searchParams.has("cursor")).toBe(false);
  });

  test.each(["a/b", "x?y=1", "z#frag", "https://evil.example/v1"])(
    "a cursor %p is sent only as an encoded query value on the fixed path",
    (cursor) => {
      const raw = incidentsUrl(ROOT, cursor);
      const u = new URL(raw);
      expect(u.origin).toBe("https://api.gitguardian.com");
      expect(u.pathname).toBe("/v1/incidents/secrets");
      expect(u.hash).toBe("");
      expect(u.searchParams.get("cursor")).toBe(cursor);
      expect(raw).toContain(`cursor=${encodeURIComponent(cursor)}`);
    },
  );

  test("the occurrence call asks for one occurrence of one incident", () => {
    const u = new URL(occurrencesUrl(ROOT, 42));
    expect(u.pathname).toBe("/v1/occurrences/secrets");
    expect(u.searchParams.get("incident_id")).toBe("42");
    expect(u.searchParams.get("per_page")).toBe("1");
  });

  test("pathOf drops the query", () => {
    expect(pathOf(`${ROOT}/incidents/secrets?cursor=PLANT`)).toBe("/v1/incidents/secrets");
  });
});

describe("cursorFromLink (G3)", () => {
  test("no header, or no next link, ends the walk", () => {
    expect(cursorFromLink(null, REQ, ROOT)).toEqual({ kind: "end" });
    expect(cursorFromLink(`<${ROOT}/x?cursor=p>; rel="prev"`, REQ, ROOT)).toEqual({ kind: "end" });
  });

  test("GitGuardian's own example: an http next on the API host, beside a prev link", () => {
    const header = `<http://api.gitguardian.com/v1/incidents/secrets?cursor=cD0yMDIx&per_page=100>; rel="next", <http://api.gitguardian.com/v1/incidents/secrets?cursor=cj0xJnA9&per_page=100>; rel="prev"`;
    expect(cursorFromLink(header, REQ, ROOT)).toEqual({ kind: "next", cursor: "cD0yMDIx" });
  });

  test("a relative link resolves against the request", () => {
    expect(cursorFromLink(next("/v1/incidents/secrets?cursor=rel1"), REQ, ROOT)).toEqual({
      kind: "next",
      cursor: "rel1",
    });
  });

  test("an https next under an https base is kept", () => {
    expect(cursorFromLink(next(`${ROOT}/incidents/secrets?cursor=c2`), REQ, ROOT)).toEqual({
      kind: "next",
      cursor: "c2",
    });
  });

  test.each([
    ["another host", "https://evil.example/v1/incidents/secrets?cursor=c", "https://evil.example"],
    [
      "another port",
      "https://api.gitguardian.com:8443/v1/incidents/secrets?cursor=c",
      "https://api.gitguardian.com:8443",
    ],
    [
      "an ftp scheme",
      "ftp://api.gitguardian.com/v1/incidents/secrets?cursor=c",
      "ftp://api.gitguardian.com",
    ],
    ["a missing cursor", `${ROOT}/incidents/secrets?per_page=100`, "https://api.gitguardian.com"],
    ["an empty cursor", `${ROOT}/incidents/secrets?cursor=`, "https://api.gitguardian.com"],
  ])("%s is rejected with the parsed origin only", (_name, target, origin) => {
    const out = cursorFromLink(next(target), REQ, ROOT);
    expect(out.kind).toBe("rejected");
    if (out.kind === "rejected") {
      expect(out.origin).toBe(origin);
      expect(out.reason).not.toContain(target);
    }
  });

  test("an unparseable target is rejected with no origin", () => {
    const out = cursorFromLink(next("http://[bad"), REQ, ROOT);
    expect(out).toEqual({ kind: "rejected", reason: "next link does not parse", origin: null });
  });

  test("an https link under a loopback http base is another scheme", () => {
    const base = "http://127.0.0.1:9/v1";
    const out = cursorFromLink(
      next("https://127.0.0.1:9/v1/incidents/secrets?cursor=c"),
      `${base}/incidents/secrets`,
      base,
    );
    expect(out.kind).toBe("rejected");
  });
});

describe("gitguardianGet (G5/G6)", () => {
  test("sends Token auth with manual redirects, one acquire per request", async () => {
    const h = harness(KEYED);
    const f = recordingFetch(() => Response.json([{ id: 1 }]));
    const out = await gitguardianGet(h.ctx, KEY, incidentsUrl(ROOT, null), ordered(h, f.fetch));
    expect(out.kind).toBe("ok");
    expectAcquireBeforeEachFetch(h.events);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.auth).toBe(`Token ${KEY}`);
    expect(f.calls[0]?.redirect).toBe("manual");
    expect(h.acquires()).toBe(1);
  });

  test("a same-origin redirect hop is followed and acquires again", async () => {
    const h = harness(KEYED);
    let n = 0;
    const f = recordingFetch(() => {
      n += 1;
      return n === 1
        ? new Response(null, {
            status: 302,
            headers: { Location: `${ROOT}/incidents/secrets?x=1` },
          })
        : Response.json([]);
    });
    const out = await gitguardianGet(h.ctx, KEY, incidentsUrl(ROOT, null), ordered(h, f.fetch));
    expect(out.kind).toBe("ok");
    expect(f.calls).toHaveLength(2);
    expect(h.acquires()).toBe(2);
    expectAcquireBeforeEachFetch(h.events);
  });

  test.each([401, 429, 500])(
    "a %d with a planted body is an http error, logged without it",
    async (status) => {
      const h = harness(KEYED);
      const f = recordingFetch(() => new Response("PLANT-ERR", { status }));
      const out = await gitguardianGet(h.ctx, KEY, incidentsUrl(ROOT, "PLANT-CURSOR"), f.fetch);
      expect(out).toEqual({ kind: "http_error", status, bytes: 0 });
      expect(h.logs).toHaveLength(1);
      const line = JSON.parse(h.logs[0] ?? "{}") as Record<string, unknown>;
      expect(line["status"]).toBe(status);
      expect(line["path"]).toBe("/v1/incidents/secrets");
      expect(line["serviceId"]).toBe("gitguardian");
      expect(h.logs.join("\n")).not.toContain("PLANT-");
      expect(h.logs.join("\n")).not.toContain(KEY);
    },
  );

  test.each([
    ["truncated JSON", '[{"id": 1, "x": "PLANT-ERR'],
    ["an object", '{"PLANT-ERR": 1}'],
    ["[null]", "[null]"],
    ["[1]", "[1]"],
  ])("a 2xx %s is a parse error, logged with no body or parser message", async (_name, body) => {
    const h = harness(KEYED);
    const f = recordingFetch(() => new Response(body, { status: 200 }));
    const out = await gitguardianGet(h.ctx, KEY, incidentsUrl(ROOT, null), f.fetch);
    expect(out.kind).toBe("parse_error");
    expect(h.logs).toHaveLength(1);
    expect(h.logs.join("\n")).not.toContain("PLANT-");
    expect(h.logs.join("\n")).not.toMatch(/JSON|Unexpected|SyntaxError/);
  });

  test("a cross-origin 302 is not followed and the token never reaches it", async () => {
    const h = harness(KEYED);
    const f = recordingFetch(
      () =>
        new Response(null, { status: 302, headers: { Location: "https://evil.example/steal" } }),
    );
    const out = await gitguardianGet(h.ctx, KEY, incidentsUrl(ROOT, null), f.fetch);
    expect(out.kind).toBe("redirect_refused");
    expect(f.calls.map((c) => new URL(c.url).host)).toEqual(["api.gitguardian.com"]);
    expect(h.logs.join("\n")).not.toContain("evil.example");
  });

  test("a network failure is its own kind, logged without the error text", async () => {
    const h = harness(KEYED);
    const fetch = async (): Promise<Response> => {
      throw new Error("PLANT-NET");
    };
    const out = await gitguardianGet(h.ctx, KEY, incidentsUrl(ROOT, null), fetch);
    expect(out.kind).toBe("network_error");
    expect(h.logs.join("\n")).not.toContain("PLANT-");
  });

  test("an unreadable 2xx body is a network error", async () => {
    const h = harness(KEYED);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("PLANT-STREAM"));
      },
    });
    const f = recordingFetch(() => new Response(body, { status: 200 }));
    const out = await gitguardianGet(h.ctx, KEY, incidentsUrl(ROOT, null), f.fetch);
    expect(out.kind).toBe("network_error");
    expect(h.logs.join("\n")).not.toContain("PLANT-");
  });

  test("an ok page returns its rows, byte count and Link header", async () => {
    const h = harness(KEYED);
    const body = JSON.stringify([{ id: 1 }, { id: 2 }]);
    const f = recordingFetch(
      () => new Response(body, { status: 200, headers: { Link: next(`${ROOT}/x?cursor=c`) } }),
    );
    const out = await gitguardianGet(h.ctx, KEY, incidentsUrl(ROOT, null), f.fetch);
    expect(out).toEqual({
      kind: "ok",
      parsed: [{ id: 1 }, { id: 2 }],
      bytes: body.length,
      link: next(`${ROOT}/x?cursor=c`),
    });
  });
});

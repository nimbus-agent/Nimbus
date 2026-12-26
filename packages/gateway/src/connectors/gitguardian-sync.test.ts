import { describe, expect, test } from "bun:test";
import { SyncRequestFailedError } from "../sync/types.ts";

import { createStubVault, testConnectorSyncNoop } from "./connector-sync-test-helpers.ts";
import {
  createGitguardianSyncable,
  decodeGitguardianResume,
  MAX_INCIDENT_PAGES,
} from "./gitguardian-sync.ts";
import {
  cursorFor,
  expectAcquireBeforeEachFetch,
  harness,
  inc,
  isIncidentList,
  isOccurrenceList,
  KEY,
  nextLink,
  occurrence,
  ordered,
  page,
  ROOT,
  recordingFetch,
  runSync,
} from "./gitguardian-sync-test-helpers.ts";

const KEYED = { "gitguardian.api_key": KEY };

const never = recordingFetch(() => {
  throw new Error("no request expected");
});

describe("gitguardian sync: credentials and base (G5)", () => {
  testConnectorSyncNoop(
    "no api_key is a no-op",
    () => createGitguardianSyncable({ ensureGitguardianMcpRunning: async () => {} }),
    createStubVault({ "gitguardian.api_key": null }),
  );

  test("a blank api_key is a no-op with no request", async () => {
    const h = harness({ "gitguardian.api_key": "  " });
    const f = recordingFetch(() => page([]));
    const r = await runSync(h, f.fetch, "kept");
    expect(r.cursor).toBe("kept");
    expect(f.calls).toHaveLength(0);
  });

  test.each([
    "http://example.com/v1",
    "https://u:p@h/v1",
    "https://h/v1?x=1",
    "https://h/v1#f",
    "not a url",
  ])("an unsafe api_url %p: no-op, one warning naming the key and not the value", async (url) => {
    const h = harness({ "gitguardian.api_key": KEY, "gitguardian.api_url": url });
    const f = recordingFetch(() => page([]));
    const r = await runSync(h, f.fetch, null);
    expect(r.itemsUpserted).toBe(0);
    expect(r.cursor).toBeNull();
    expect(f.calls).toHaveLength(0);
    expect(h.logs).toHaveLength(1);
    expect(h.logs[0]).toContain("gitguardian.api_url");
    expect(h.logs[0]).not.toContain(url);
    expect(h.logs[0]).not.toContain(KEY);
  });

  test("a loopback http api_url is allowed and used as the base", async () => {
    const h = harness({
      "gitguardian.api_key": KEY,
      "gitguardian.api_url": "http://127.0.0.1:9/v1/",
    });
    const f = recordingFetch(() => page([]));
    await runSync(h, f.fetch);
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]?.url.startsWith("http://127.0.0.1:9/v1/incidents/secrets?")).toBe(true);
  });

  test("the first request: default base, Token auth, newest first, 100 per page, no status filter", async () => {
    const h = harness(KEYED);
    const f = recordingFetch(() => page([]));
    const r = await runSync(h, f.fetch);
    expect(f.calls).toHaveLength(1);
    const u = new URL(f.calls[0]?.url ?? "");
    expect(`${u.origin}${u.pathname}`).toBe(`${ROOT}/incidents/secrets`);
    expect(u.searchParams.get("ordering")).toBe("-date");
    expect(u.searchParams.get("per_page")).toBe("100");
    expect(u.searchParams.has("status")).toBe(false);
    expect(f.calls[0]?.auth).toBe(`Token ${KEY}`);
    expect(r.hasMore).toBe(false);
    expect(decodeGitguardianResume(r.cursor)).toBeNull();
    expect(r.cursor).toBe(cursorFor(null));
  });

  test("ensure-MCP runs before anything else", async () => {
    let ensured = 0;
    const h = harness({ "gitguardian.api_key": null });
    const sync = createGitguardianSyncable({
      ensureGitguardianMcpRunning: async () => {
        ensured += 1;
      },
      fetch: never.fetch,
    });
    await sync.sync(h.ctx, null);
    expect(ensured).toBe(1);
  });
});

describe("gitguardian sync: the Link walk (G3)", () => {
  test("GitGuardian's http next link with a prev continues the walk", async () => {
    const h = harness(KEYED);
    const f = recordingFetch((u) => {
      if (u.searchParams.get("cursor") === null) {
        return page(
          [inc(1, { occurrences_count: null })],
          `<http://api.gitguardian.com/v1/incidents/secrets?cursor=P2&per_page=100>; rel="next", <http://api.gitguardian.com/v1/incidents/secrets?cursor=P0>; rel="prev"`,
        );
      }
      if (isIncidentList(u)) {
        return page([inc(2)]);
      }
      return occurrence();
    });
    const r = await runSync(h, f.fetch);
    const pages = f.calls.filter((c) => isIncidentList(new URL(c.url)));
    expect(pages).toHaveLength(2);
    // The second page is requested on the base's https origin, never the link's http one.
    expect(pages[1]?.url.startsWith(`${ROOT}/incidents/secrets?`)).toBe(true);
    expect(new URL(pages[1]?.url ?? "").searchParams.get("cursor")).toBe("P2");
    expect(r.itemsUpserted).toBe(2);
    expect(r.cursor).toBe(cursorFor(null));
    expect(r.hasMore).toBe(false);
  });

  test("a relative next link continues", async () => {
    const h = harness(KEYED);
    const f = recordingFetch((u) => {
      if (!isIncidentList(u)) return occurrence();
      return u.searchParams.get("cursor") === null
        ? page([inc(1)], nextLink("/v1/incidents/secrets?cursor=R2"))
        : page([inc(2)]);
    });
    const r = await runSync(h, f.fetch);
    expect(r.itemsUpserted).toBe(2);
  });

  test.each([
    ["a cross-host link", "https://evil.example/v1/incidents/secrets?cursor=c"],
    [
      "a same-host link on another port",
      "https://api.gitguardian.com:444/v1/incidents/secrets?cursor=c",
    ],
    ["an ftp link", "ftp://api.gitguardian.com/v1/incidents/secrets?cursor=c"],
    ["an unparseable target", "http://[bad"],
    ["a missing cursor", `${ROOT}/incidents/secrets?per_page=100`],
    ["an empty cursor", `${ROOT}/incidents/secrets?cursor=`],
  ])("%s ends the walk with resume null and a warning without the header", async (_n, target) => {
    const h = harness(KEYED);
    const header = `${nextLink(target)}; title="PLANT-LINK"`;
    const f = recordingFetch((u) => (isIncidentList(u) ? page([inc(1)], header) : occurrence()));
    const r = await runSync(h, f.fetch, cursorFor("stored"));
    expect(f.calls.filter((c) => isIncidentList(new URL(c.url)))).toHaveLength(1);
    expect(r.cursor).toBe(cursorFor(null));
    expect(r.hasMore).toBe(false);
    expect(r.itemsUpserted).toBe(1);
    const all = h.logs.join("\n");
    expect(h.logs).toHaveLength(1);
    expect(all).not.toContain("PLANT-LINK");
    expect(all).not.toContain(target);
    expect(all).not.toContain("rel=");
  });

  test.each(["a/b", "x?y=1", "z#frag", "https://evil"])(
    "a next cursor %p is sent only as an encoded value on the fixed path",
    async (value) => {
      const h = harness(KEYED);
      const link = nextLink(`${ROOT}/incidents/secrets?cursor=${encodeURIComponent(value)}`);
      const f = recordingFetch((u) => {
        if (!isIncidentList(u)) return occurrence();
        return u.searchParams.get("cursor") === null ? page([], link) : page([]);
      });
      await runSync(h, f.fetch);
      const second = f.calls[1]?.url ?? "";
      const u = new URL(second);
      expect(u.origin).toBe("https://api.gitguardian.com");
      expect(u.pathname).toBe("/v1/incidents/secrets");
      expect(u.searchParams.get("cursor")).toBe(value);
      expect(second).toContain(`cursor=${encodeURIComponent(value)}`);
    },
  );

  test("the page budget stops at 10, saves resume, and the next cycle starts from it", async () => {
    const h = harness(KEYED);
    const f = recordingFetch((u) => {
      const n = Number(u.searchParams.get("cursor") ?? "0");
      return page([], nextLink(`${ROOT}/incidents/secrets?cursor=${n + 1}`));
    });
    const r1 = await runSync(h, f.fetch);
    expect(f.calls).toHaveLength(MAX_INCIDENT_PAGES);
    expect(r1.hasMore).toBe(false);
    expect(decodeGitguardianResume(r1.cursor)).toBe(String(MAX_INCIDENT_PAGES));

    const g = recordingFetch(() => page([]));
    const r2 = await runSync(h, g.fetch, r1.cursor);
    expect(new URL(g.calls[0]?.url ?? "").searchParams.get("cursor")).toBe("10");
    // A finished walk resets resume to the top.
    expect(decodeGitguardianResume(r2.cursor)).toBeNull();
    expect(r2.hasMore).toBe(false);
  });

  test("an unreadable or foreign cursor starts from the top", async () => {
    for (const c of ["junk", "nimbus-gitguardian1:@@@", "nimbus-semgrep1:eyJwYXNzIjoxfQ"]) {
      const h = harness(KEYED);
      const f = recordingFetch(() => page([]));
      await runSync(h, f.fetch, c);
      expect(new URL(f.calls[0]?.url ?? "").searchParams.has("cursor")).toBe(false);
    }
  });
});

describe("gitguardian sync: request errors (G3/G6)", () => {
  test.each([
    ["a 500", () => new Response("PLANT-ERR", { status: 500 })],
    ["a parse error", () => new Response('[{"id": 1, "PLANT-ERR', { status: 200 })],
  ])("%s on the first page fails the run", async (_n, respond) => {
    const h = harness(KEYED);
    const f = recordingFetch(respond);
    const run = runSync(h, f.fetch, cursorFor("S1"));
    await expect(run).rejects.toBeInstanceOf(SyncRequestFailedError);
    await expect(run).rejects.toThrow(/^gitguardian incidents: (HTTP 500|the answer had)/);
    await expect(run).rejects.not.toThrow("PLANT-");
    expect(h.logs.join("\n")).not.toContain("PLANT-");
  });

  test("a first request that gets no answer fails the run", async () => {
    const h = harness(KEYED);
    const f = recordingFetch(() => {
      throw new Error("connect ECONNREFUSED PLANT-HOST");
    });
    await expect(runSync(h, f.fetch, null)).rejects.toThrow(
      new SyncRequestFailedError("gitguardian incidents: the service could not be reached"),
    );
  });

  test("a page-3 error resumes from page 3 and keeps pages 1-2", async () => {
    const h = harness(KEYED);
    const f = recordingFetch((u) => {
      if (isOccurrenceList(u)) return occurrence();
      const c = u.searchParams.get("cursor");
      if (c === null) return page([inc(1)], nextLink(`${ROOT}/incidents/secrets?cursor=p2`));
      if (c === "p2") return page([inc(2)], nextLink(`${ROOT}/incidents/secrets?cursor=p3`));
      return new Response("PLANT-ERR", { status: 500 });
    });
    const r = await runSync(h, f.fetch);
    expect(r.itemsUpserted).toBe(2);
    expect(decodeGitguardianResume(r.cursor)).toBe("p3");
    expect(r.hasMore).toBe(false);
  });

  test.each([401, 429, 500])(
    "a first-page %d with a planted body: fails the run, no PLANT- logged",
    async (status) => {
      const h = harness(KEYED);
      const f = recordingFetch(() => new Response("PLANT-ERR", { status }));
      await expect(runSync(h, f.fetch, cursorFor("c"))).rejects.toThrow(
        `gitguardian incidents: HTTP ${String(status)}`,
      );
      const line = JSON.parse(h.logs[0] ?? "{}") as Record<string, unknown>;
      expect(line["status"]).toBe(status);
      expect(line["path"]).toBe("/v1/incidents/secrets");
      expect(h.logs.join("\n")).not.toContain("PLANT-");
    },
  );

  test.each(["{}", "[null]", "[1]"])("a 2xx %s incident page is a parse error", async (body) => {
    const h = harness(KEYED);
    const run = runSync(h, recordingFetch(() => new Response(body)).fetch, cursorFor("c"));
    await expect(run).rejects.toThrow("gitguardian incidents: the answer had an unexpected shape");
  });

  test("a cross-origin 302 is not followed and the token is not sent to it", async () => {
    const h = harness(KEYED);
    const f = recordingFetch(
      () => new Response(null, { status: 302, headers: { Location: "https://evil.example/x" } }),
    );
    await expect(runSync(h, f.fetch, cursorFor("c"))).rejects.toThrow(
      "gitguardian incidents: the service answered with a redirect, which is not followed",
    );
    expect(f.calls).toHaveLength(1);
    expect(f.calls.every((c) => new URL(c.url).host === "api.gitguardian.com")).toBe(true);
  });
});

describe("gitguardian sync: a rejected resume cursor (G3 ruling)", () => {
  const PINO_KEYS = ["hostname", "level", "msg", "pid", "time"];

  test.each([400, 404, 410])(
    "a %d on a RESUMED first page resets resume to null with one fixed warning",
    async (status) => {
      const h = harness(KEYED);
      const f = recordingFetch(() => new Response("PLANT-ERR", { status }));
      const r = await runSync(h, f.fetch, cursorFor("PLANT-STALE"));
      expect(f.calls).toHaveLength(1);
      expect(r.cursor).toBe(cursorFor(null));
      expect(r.hasMore).toBe(false);
      const lines = h.logs.map((l) => JSON.parse(l) as Record<string, unknown>);
      const rejected = lines.filter((l) => l["reason"] === "resume cursor rejected");
      expect(rejected).toHaveLength(1);
      const line = rejected[0] ?? {};
      expect(
        Object.keys(line)
          .filter((k) => !PINO_KEYS.includes(k))
          .sort(),
      ).toEqual(["path", "reason", "serviceId", "status"]);
      expect(line["serviceId"]).toBe("gitguardian");
      expect(line["status"]).toBe(status);
      expect(line["path"]).toBe("/v1/incidents/secrets");
      expect(h.logs.join("\n")).not.toContain("PLANT-");
    },
  );

  test.each([
    ["a 401", () => new Response("x", { status: 401 })],
    ["a 403", () => new Response("x", { status: 403 })],
    ["a 429", () => new Response("x", { status: 429 })],
    ["a 500", () => new Response("x", { status: 500 })],
    ["a 503", () => new Response("x", { status: 503 })],
    ["a parse error", () => new Response("[1]", { status: 200 })],
    [
      "a refused redirect",
      () => new Response(null, { status: 302, headers: { Location: "https://evil.example/x" } }),
    ],
  ])("%s on a resumed first page fails the run and resets nothing", async (_n, respond) => {
    const h = harness(KEYED);
    const run = runSync(h, recordingFetch(respond).fetch, cursorFor("S"));
    await expect(run).rejects.toBeInstanceOf(SyncRequestFailedError);
    expect(h.logs.join("\n")).not.toContain("resume cursor rejected");
  });

  test.each([
    [400, null],
    [404, null],
    [410, "junk"],
    [404, "nimbus-semgrep1:eyJwYXNzIjoxfQ"],
  ])("a %d on a first page that did not resume fails the run from %p", async (status, incoming) => {
    const h = harness(KEYED);
    const f = recordingFetch(() => new Response("x", { status }));
    await expect(runSync(h, f.fetch, incoming)).rejects.toThrow(
      `gitguardian incidents: HTTP ${String(status)}`,
    );
    expect(h.logs.join("\n")).not.toContain("resume cursor rejected");
  });

  test("a 404 on page 2 resumes from page 2 (the ruling is for a resumed first page only)", async () => {
    const h = harness(KEYED);
    const f = recordingFetch((u) => {
      if (isOccurrenceList(u)) return occurrence();
      return u.searchParams.get("cursor") === null
        ? page([inc(1)], nextLink(`${ROOT}/incidents/secrets?cursor=p2`))
        : new Response("x", { status: 404 });
    });
    const r = await runSync(h, f.fetch);
    expect(decodeGitguardianResume(r.cursor)).toBe("p2");
    expect(r.itemsUpserted).toBe(1);
  });
});

describe("gitguardian sync: rate limit (G5/G8)", () => {
  test("acquire is called exactly once per outbound request", async () => {
    const h = harness(KEYED);
    const f = recordingFetch((u) => {
      if (isOccurrenceList(u)) return occurrence();
      return u.searchParams.get("cursor") === null
        ? page([inc(1), inc(2)], nextLink(`${ROOT}/incidents/secrets?cursor=p2`))
        : page([inc(3)]);
    });
    await runSync(h, ordered(h, f.fetch));
    // 2 incident pages + 3 occurrence calls, each preceded by its own acquire.
    expect(f.calls).toHaveLength(5);
    expect(h.acquires()).toBe(f.calls.length);
    expectAcquireBeforeEachFetch(h.events);
  });

  test("the syncable's shape: 10-minute interval, 30-day depth", () => {
    const s = createGitguardianSyncable({ ensureGitguardianMcpRunning: async () => {} });
    expect(s.serviceId).toBe("gitguardian");
    expect(s.defaultIntervalMs).toBe(10 * 60 * 1000);
    expect(s.initialSyncDepthDays).toBe(30);
  });

  test("with no injected fetch or clock it uses the global fetch and Date.now", async () => {
    const h = harness(KEYED);
    const original = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      seen.push(String(input));
      return page([inc(1, { occurrences_count: null })]);
    }) as typeof fetch;
    try {
      const s = createGitguardianSyncable({ ensureGitguardianMcpRunning: async () => {} });
      const before = Date.now();
      const r = await s.sync(h.ctx, null);
      expect(r.itemsUpserted).toBe(1);
      expect(seen[0]?.startsWith(`${ROOT}/incidents/secrets?`)).toBe(true);
      const synced = h.db
        .query("SELECT synced_at FROM item WHERE service = 'gitguardian'")
        .get() as {
        synced_at: number;
      };
      expect(synced.synced_at).toBeGreaterThanOrEqual(before);
    } finally {
      globalThis.fetch = original;
    }
  });
});

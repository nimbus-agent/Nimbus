import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fetchRegistryBytes } from "./registry-fetch.ts";
import { setupRegistryFetchTests } from "./testing/registry-fetch.test-helpers.ts";

const META = { method: "registry.index" as const, maxBytes: 1024 };

const fixture = setupRegistryFetchTests();
const { ledgerCount, deps, serve } = fixture;

describe("fetchRegistryBytes: remote", () => {
  test("appends exactly one registry row before the request", async () => {
    const url = serve(() => new Response("{}"));
    let rowsAtCall = -1;
    const d = deps({
      fetchFn: (u, init) => {
        rowsAtCall = ledgerCount();
        return fetch(u, init);
      },
    });
    await fetchRegistryBytes(d, { name: "main", url }, "index.json", META);
    expect(rowsAtCall).toBe(1);
    expect(ledgerCount()).toBe(1);
  });

  test("append failure means no request", async () => {
    fixture.db.run("DROP TABLE egress_ledger");
    let called = false;
    const d = deps({
      fetchFn: () => {
        called = true;
        return Promise.resolve(new Response("{}"));
      },
    });
    await expect(
      fetchRegistryBytes(d, { name: "main", url: "https://reg.example/" }, "index.json", META),
    ).rejects.toThrow();
    expect(called).toBe(false);
  });

  test("air-gap refuses remote and appends nothing", async () => {
    let called = false;
    const d = deps({
      enforceAirGap: () => true,
      fetchFn: () => {
        called = true;
        return Promise.resolve(new Response("{}"));
      },
    });
    await expect(
      fetchRegistryBytes(d, { name: "main", url: "https://reg.example/" }, "index.json", META),
    ).rejects.toThrow("ERR_REGISTRY_AIR_GAP");
    expect(called).toBe(false);
    expect(ledgerCount()).toBe(0);
  });

  test("streaming cap aborts at maxBytes", async () => {
    const url = serve(
      () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array(600));
              c.enqueue(new Uint8Array(600));
              c.close();
            },
          }),
        ),
    );
    await expect(
      fetchRegistryBytes(deps(), { name: "main", url }, "index.json", META),
    ).rejects.toThrow("ERR_REGISTRY_TOO_LARGE");
  });

  test("content-length over the cap refuses before reading", async () => {
    const d = deps({
      fetchFn: () =>
        Promise.resolve({
          status: 200,
          headers: new Headers({ "content-length": "5000" }),
          body: null,
        } as unknown as Response),
    });
    await expect(
      fetchRegistryBytes(d, { name: "main", url: "https://reg.example/" }, "index.json", META),
    ).rejects.toThrow("ERR_REGISTRY_TOO_LARGE");
  });

  test("a redirect to http on a non-loopback host refuses", async () => {
    const d = deps({
      production: true,
      fetchFn: () =>
        Promise.resolve(
          new Response(null, { status: 302, headers: { location: "http://evil.example/x" } }),
        ),
    });
    await expect(
      fetchRegistryBytes(d, { name: "main", url: "https://reg.example/" }, "index.json", META),
    ).rejects.toThrow("ERR_REGISTRY_TRANSPORT_REFUSED");
  });

  test("an https registry cannot redirect to loopback http, nor to file:", async () => {
    for (const location of ["http://127.0.0.1:1/x", "file:///etc/passwd"]) {
      const d = deps({
        fetchFn: () => Promise.resolve(new Response(null, { status: 302, headers: { location } })),
      });
      await expect(
        fetchRegistryBytes(d, { name: "main", url: "https://reg.example/" }, "index.json", META),
      ).rejects.toThrow("ERR_REGISTRY_TRANSPORT_REFUSED");
    }
  });

  test("follows up to three redirects, a fourth refuses", async () => {
    let n = 0;
    const d = deps({
      fetchFn: () => {
        n++;
        return Promise.resolve(
          n <= 3
            ? new Response(null, { status: 301, headers: { location: `/hop${n}` } })
            : new Response("ok"),
        );
      },
    });
    const out = await fetchRegistryBytes(
      d,
      { name: "main", url: "https://reg.example/" },
      "index.json",
      META,
    );
    expect(new TextDecoder().decode(out)).toBe("ok");

    const always = deps({
      fetchFn: () =>
        Promise.resolve(new Response(null, { status: 302, headers: { location: "/again" } })),
    });
    await expect(
      fetchRegistryBytes(always, { name: "main", url: "https://reg.example/" }, "index.json", META),
    ).rejects.toThrow("ERR_REGISTRY_UNREACHABLE");
  });

  test("a redirect hop appends its own row naming the hop's host", async () => {
    const second = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    try {
      const url = serve(
        () =>
          new Response(null, {
            status: 302,
            headers: { location: `http://127.0.0.1:${second.port}/x` },
          }),
      );
      await fetchRegistryBytes(deps(), { name: "main", url }, "index.json", META);
      const rows = fixture.db
        .query("SELECT payload_summary FROM egress_ledger ORDER BY id")
        .all() as {
        payload_summary: string;
      }[];
      expect(rows).toHaveLength(2);
      expect(JSON.parse(rows[0]?.payload_summary ?? "{}").host).toBe(
        `127.0.0.1:${fixture.server?.port}`,
      );
      expect(JSON.parse(rows[1]?.payload_summary ?? "{}").host).toBe(`127.0.0.1:${second.port}`);
    } finally {
      second.stop(true);
    }
  });

  test("an append failure on hop 2 means hop 2's request never happens", async () => {
    const calls: string[] = [];
    const d = deps({
      fetchFn: (u) => {
        calls.push(u);
        fixture.db.run("DROP TABLE egress_ledger");
        return Promise.resolve(new Response(null, { status: 302, headers: { location: "/next" } }));
      },
    });
    await expect(
      fetchRegistryBytes(d, { name: "main", url: "https://reg.example/" }, "index.json", META),
    ).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  test("404 is NOT_FOUND, other non-2xx and network errors are UNREACHABLE", async () => {
    const mk = (status: number) =>
      deps({ fetchFn: () => Promise.resolve(new Response("x", { status })) });
    const reg = { name: "main", url: "https://reg.example/" };
    await expect(fetchRegistryBytes(mk(404), reg, "index.json", META)).rejects.toThrow(
      "ERR_REGISTRY_NOT_FOUND",
    );
    await expect(fetchRegistryBytes(mk(500), reg, "index.json", META)).rejects.toThrow(
      "ERR_REGISTRY_UNREACHABLE",
    );
    const boom = deps({ fetchFn: () => Promise.reject(new Error("ECONNREFUSED")) });
    await expect(fetchRegistryBytes(boom, reg, "index.json", META)).rejects.toThrow(
      "ERR_REGISTRY_UNREACHABLE",
    );
  });
});

describe("fetchRegistryBytes: local", () => {
  test("local fetch appends nothing and works under air-gap", async () => {
    const root = join(fixture.tmp, "Zoë Q", "reg");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "index.json"), "hello");
    const d = deps({
      enforceAirGap: () => true,
      fetchFn: () => Promise.reject(new Error("no network expected")),
    });
    const out = await fetchRegistryBytes(d, { name: "loc", url: root }, "index.json", META);
    expect(new TextDecoder().decode(out)).toBe("hello");
    expect(ledgerCount()).toBe(0);
  });

  test("missing root, missing file, and oversize file", async () => {
    const root = join(fixture.tmp, "reg");
    await expect(
      fetchRegistryBytes(deps(), { name: "loc", url: root }, "index.json", META),
    ).rejects.toThrow("ERR_REGISTRY_UNREACHABLE");
    mkdirSync(root);
    await expect(
      fetchRegistryBytes(deps(), { name: "loc", url: root }, "index.json", META),
    ).rejects.toThrow("ERR_REGISTRY_NOT_FOUND");
    writeFileSync(join(root, "index.json"), new Uint8Array(2000));
    await expect(
      fetchRegistryBytes(deps(), { name: "loc", url: root }, "index.json", META),
    ).rejects.toThrow("ERR_REGISTRY_TOO_LARGE");
  });

  test("a resource that is a directory is refused as not found", async () => {
    const root = join(fixture.tmp, "reg");
    mkdirSync(join(root, "index.json"), { recursive: true });
    await expect(
      fetchRegistryBytes(deps(), { name: "loc", url: root }, "index.json", META),
    ).rejects.toThrow("ERR_REGISTRY_NOT_FOUND");
  });
});

describe("fetchRegistryBytes: caller signal and edge responses", () => {
  const REMOTE = { name: "main", url: "https://reg.example/r" };

  test("an already-aborted caller signal aborts the request as UNREACHABLE", async () => {
    const caller = new AbortController();
    caller.abort(new Error("owner cancelled"));
    let sawAborted: boolean | undefined;
    const d = deps({
      fetchFn: async (_u, init) => {
        sawAborted = init?.signal?.aborted;
        throw new Error("The operation was aborted");
      },
    });
    await expect(fetchRegistryBytes(d, REMOTE, "index.json", META, caller.signal)).rejects.toThrow(
      "ERR_REGISTRY_UNREACHABLE",
    );
    expect(sawAborted).toBe(true);
  });

  test("a caller abort while the request is in flight reaches the request", async () => {
    const caller = new AbortController();
    const d = deps({
      fetchFn: (_u, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted mid-flight")));
          caller.abort();
        }),
    });
    await expect(fetchRegistryBytes(d, REMOTE, "index.json", META, caller.signal)).rejects.toThrow(
      /ERR_REGISTRY_UNREACHABLE.*aborted mid-flight/,
    );
  });

  test("a live caller signal lets the request complete, and a later abort touches nothing", async () => {
    const caller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    const d = deps({
      fetchFn: async (_u, init) => {
        requestSignal = init?.signal ?? undefined;
        return new Response("abc", { status: 200 });
      },
    });
    const out = await fetchRegistryBytes(d, REMOTE, "index.json", META, caller.signal);
    expect(new TextDecoder().decode(out)).toBe("abc");
    // The caller's listener was removed: aborting it now no longer reaches the finished request.
    caller.abort();
    expect(requestSignal?.aborted).toBe(false);
  });

  test("a 2xx answer with no body reads as zero bytes", async () => {
    const d = deps({ fetchFn: async () => new Response(null, { status: 204 }) });
    const out = await fetchRegistryBytes(d, REMOTE, "index.json", META);
    expect(out.byteLength).toBe(0);
  });

  test("a redirect with a missing or empty Location is UNREACHABLE", async () => {
    for (const headers of [{}, { location: "" }]) {
      const d = deps({ fetchFn: async () => new Response(null, { status: 302, headers }) });
      await expect(fetchRegistryBytes(d, REMOTE, "index.json", META)).rejects.toThrow(
        /ERR_REGISTRY_UNREACHABLE.*without a Location/,
      );
    }
  });

  test("a non-Error rejection from the transport is UNREACHABLE with a generic reason", async () => {
    const d = deps({
      fetchFn: () => Promise.reject("socket hang up" as unknown as Error),
    });
    await expect(fetchRegistryBytes(d, REMOTE, "index.json", META)).rejects.toThrow(
      /ERR_REGISTRY_UNREACHABLE.*registry request failed/,
    );
  });

  test("a local registry path that is a file, not a directory, is UNREACHABLE", async () => {
    const file = join(fixture.tmp, "not-a-dir");
    writeFileSync(file, "x");
    await expect(
      fetchRegistryBytes(deps(), { name: "loc", url: file }, "index.json", META),
    ).rejects.toThrow(/ERR_REGISTRY_UNREACHABLE.*not a directory/);
  });
});

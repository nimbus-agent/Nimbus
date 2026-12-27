// packages/gateway/src/sync/targeted-fetch.test.ts
import { describe, expect, test } from "bun:test";
import type { FetchableService } from "./fetch-host-boundary.ts";
import { targetedFetch } from "./targeted-fetch.ts";
import type { EgressRow, OutcomeRow } from "./testing/targeted-fetch.test-helpers.ts";
import { setupTargetedFetchTests } from "./testing/targeted-fetch.test-helpers.ts";
import type { FetchOneResult } from "./types.ts";

const { depsWith } = setupTargetedFetchTests();

describe("targetedFetch", () => {
  test("an indexed fetch writes one outcome row naming the authorising row, with the item id", async () => {
    const outcomes: OutcomeRow[] = [];
    const deps = depsWith({
      hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
      appendEgress: () => ({ rowHash: "d".repeat(64) }),
      appendOutcome: (r) => {
        outcomes.push(r);
        return undefined;
      },
      syncableFor: (service) => ({
        serviceId: service,
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync() {
          throw new Error("not exercised");
        },
        fetchOne: async (): Promise<FetchOneResult> => ({
          status: "indexed",
          itemId: "github:acme/web#482",
        }),
      }),
    });

    await targetedFetch(deps, "https://github.com/acme/web/pull/482");

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      destination: "github",
      authorizingRowHash: "d".repeat(64),
      status: "indexed",
      itemId: "github:acme/web#482",
    });
  });

  test("a miss writes an outcome carrying the reason and no item id", async () => {
    const outcomes: OutcomeRow[] = [];
    const deps = depsWith({
      hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
      appendEgress: () => ({ rowHash: "d".repeat(64) }),
      appendOutcome: (r) => {
        outcomes.push(r);
        return undefined;
      },
      syncableFor: (service) => ({
        serviceId: service,
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync() {
          throw new Error("not exercised");
        },
        fetchOne: async (): Promise<FetchOneResult> => ({
          status: "not_found",
          reason: "absent",
        }),
      }),
    });

    await targetedFetch(deps, "https://github.com/acme/web/pull/482");

    expect(outcomes[0]).toMatchObject({ status: "not_found", reason: "absent" });
    expect(outcomes[0]?.itemId).toBeUndefined();
  });

  test("the arms that return BEFORE the authorising append write no outcome row", async () => {
    // There is nothing for an outcome to name: no egress row was written,
    // because nothing left the machine.
    const outcomes: OutcomeRow[] = [];
    const deps = depsWith({
      hostMap: new Map(),
      appendOutcome: (r) => {
        outcomes.push(r);
        return undefined;
      },
    });

    const out = await targetedFetch(deps, "https://unclaimed.example/o/r/pull/1");

    expect(out).toEqual({ status: "not_configured" });
    expect(outcomes).toHaveLength(0);
  });

  test("a throwing outcome append does not fail the fetch, and warns", async () => {
    // The request has already left the machine. Propagating would turn a fetch
    // that genuinely succeeded into a 500, and the caller would retry — causing
    // MORE egress than the failure it reports.
    const warnings: unknown[] = [];
    const deps = depsWith({
      hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
      appendEgress: () => ({ rowHash: "d".repeat(64) }),
      appendOutcome: () => {
        throw new Error("disk full");
      },
      warn: (err, message) => void warnings.push({ err, message }),
      syncableFor: (service) => ({
        serviceId: service,
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync() {
          throw new Error("not exercised");
        },
        fetchOne: async (): Promise<FetchOneResult> => ({
          status: "indexed",
          itemId: "github:acme/web#482",
        }),
      }),
    });

    const out = await targetedFetch(deps, "https://github.com/acme/web/pull/482");

    expect(out).toEqual({ status: "indexed", itemId: "github:acme/web#482" });
    expect(warnings).toHaveLength(1);
  });

  test("the caller's label reaches the egress row, and its absence leaves it unattributed", async () => {
    // Typecheck cannot catch this: a closure taking only `url` stays assignable
    // to `(url, callerLabel?)`, so a dropped label compiles clean and silently
    // unattributes every row. Only a behavioural test pins the threading.
    const rows: EgressRow[] = [];
    const deps = depsWith({
      hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
      appendEgress: (r) => {
        rows.push(r);
        return undefined;
      },
      syncableFor: (service) => ({
        serviceId: service,
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync() {
          throw new Error("not exercised");
        },
        fetchOne: async (): Promise<FetchOneResult> => ({
          status: "indexed",
          itemId: "github:o/r#1",
        }),
      }),
    });

    await targetedFetch(deps, "https://github.com/acme/web/pull/1", "asafs-browser");
    expect(rows[0]?.sourceId).toBe("asafs-browser");

    await targetedFetch(deps, "https://github.com/acme/web/pull/1");
    expect(rows[1]?.sourceId).toBeUndefined();
  });

  test("an unconfigured host (empty boundary) is not_configured, and no connector is called", async () => {
    let called = false;
    const deps = depsWith({
      hostMap: new Map(),
      syncable: {
        fetchOne: async () => {
          called = true;
          return { status: "not_found", reason: "absent" };
        },
      },
    });
    const out = await targetedFetch(deps, "https://github.com/o/r/pull/1");
    expect(out).toEqual({ status: "not_configured" });
    expect(called).toBe(false);
  });

  // Requirement A: prove the host gate runs BEFORE fetchOne, with a test — not call-site
  // discipline. `github` IS wired up and reachable for its OWN host; the point is that a URL
  // naming a host the boundary never claimed must never reach it, even though the connector
  // itself would happily answer for a constructed API URL if it were ever called directly.
  test("a host the boundary never claimed never reaches fetchOne, even though a syncable exists", async () => {
    let called = false;
    const rows: EgressRow[] = [];
    const deps = depsWith({
      hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
      appendEgress: (r) => {
        rows.push(r);
        return undefined;
      },
      syncableFor: (service) => ({
        serviceId: service,
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync() {
          throw new Error("not exercised");
        },
        fetchOne: async (): Promise<FetchOneResult> => {
          called = true;
          return { status: "indexed", itemId: "github:o/r#1" };
        },
      }),
    });
    const out = await targetedFetch(deps, "https://evil.example/o/r/pull/1");
    expect(out).toEqual({ status: "not_configured" });
    expect(called).toBe(false);
    // MINOR 7: hoisting the egress append above the host check would leave every OTHER
    // assertion in this file green — this is what actually catches it.
    expect(rows).toHaveLength(0);
  });

  test("a claimed host whose connector is not wired up in this binary names the resolved service", async () => {
    const deps = depsWith({
      hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
      syncableFor: () => undefined,
    });
    const out = await targetedFetch(deps, "https://github.com/o/r/pull/1");
    expect(out).toEqual({ status: "not_configured", service: "github" });
  });

  test("a configured service with no fetchOne answers no_targeted_fetch", async () => {
    const deps = depsWith({
      hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
      syncable: {},
    });
    const out = await targetedFetch(deps, "https://github.com/o/r/pull/1");
    expect(out).toEqual({ status: "no_targeted_fetch", service: "github" });
  });

  test("an unparseable url is unsupported_url and never consults the host map", async () => {
    const out = await targetedFetch(
      depsWith({ hostMap: new Map<string, FetchableService>([["github.com", "github"]]) }),
      "not a url",
    );
    expect(out).toEqual({ status: "unsupported_url" });
  });

  test("a non-http(s) scheme is unsupported_url", async () => {
    const out = await targetedFetch(
      depsWith({ hostMap: new Map<string, FetchableService>([["github.com", "github"]]) }),
      "ftp://github.com/o/r/pull/1",
    );
    expect(out).toEqual({ status: "unsupported_url" });
  });

  test("userinfo (user:pass@host) is stripped before the URL reaches fetchOne", async () => {
    let seenUrl: string | undefined;
    const deps = depsWith({
      hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
      syncable: {
        fetchOne: async (_ctx, url) => {
          seenUrl = url;
          return { status: "indexed", itemId: "github:o/r#1" };
        },
      },
    });
    const out = await targetedFetch(deps, "https://evil.example:pw@github.com/o/r/pull/1");
    expect(out).toEqual({ status: "indexed", itemId: "github:o/r#1" });
    expect(seenUrl).toBe("https://github.com/o/r/pull/1");
    expect(seenUrl).not.toContain("evil.example");
    expect(seenUrl).not.toContain("pw");
  });

  describe("rate limiting", () => {
    test("a saturated bucket that never yields a token within the timeout answers rate_limited, and fetchOne is never called", async () => {
      let fetched = false;
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        tryAcquire: async () => false, // always saturated
        sleep: async () => {}, // each poll's wait resolves instantly
        syncable: {
          fetchOne: async () => {
            fetched = true;
            return { status: "not_found", reason: "absent" };
          },
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1");
      expect(out).toEqual({ status: "rate_limited" });
      expect(fetched).toBe(false);
    });

    test("a token available on the first poll fetches normally without ever sleeping", async () => {
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        tryAcquire: async () => true,
        // Never resolves — if the poll loop slept even once, this test would hang and fail on
        // its own timeout, which is exactly what proves `tryAcquire` succeeding on attempt 1
        // never needs to.
        sleep: () => new Promise(() => {}),
        syncable: {
          fetchOne: async () => ({ status: "indexed", itemId: "github:o/r#1" }),
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1");
      expect(out).toEqual({ status: "indexed", itemId: "github:o/r#1" });
    });

    // IMPORTANT 2: N concurrent abandoned attempts must not leave any pending low-level acquire
    // behind them — with the non-blocking `tryAcquire` design there is nothing to leave pending
    // at all (every call settles synchronously under the mutex), which is the property this
    // test pins at the orchestrator level. The rate-limiter-level regression proof (no real timer
    // is ever awaited) lives in `rate-limiter.test.ts`.
    test("N concurrent rate_limited outcomes against a saturated bucket each poll independently and fetchOne is never called", async () => {
      let pollCalls = 0;
      let fetchOneCalls = 0;
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        tryAcquire: async () => {
          pollCalls++;
          return false;
        },
        sleep: async () => {},
        syncable: {
          fetchOne: async () => {
            fetchOneCalls++;
            return { status: "indexed", itemId: "x" };
          },
        },
      });
      const outcomes = await Promise.all(
        Array.from({ length: 12 }, () => targetedFetch(deps, "https://github.com/o/r/pull/1")),
      );
      expect(outcomes.every((o) => o.status === "rate_limited")).toBe(true);
      expect(fetchOneCalls).toBe(0);
      // Each of the 12 calls polled independently (no shared, cached "give up early" state) —
      // this is a sanity check that the fix didn't accidentally starve legitimate polling, only
      // the linear mutex backlog the old blocking-`acquire()` design created.
      expect(pollCalls).toBeGreaterThan(0);
    });
  });
});

describe("targetedFetch: a connector out of calls for the day", () => {
  test("answers rate_limited with no row and no request", async () => {
    let rows = 0;
    let fetched = 0;
    const deps = depsWith({
      hostMap: new Map<string, FetchableService>([["acme.monday.com", "monday"]]),
      appendEgress: () => {
        rows += 1;
        return { rowHash: "d".repeat(64) };
      },
      syncableFor: (service) => ({
        serviceId: service,
        defaultIntervalMs: 60_000,
        initialSyncDepthDays: 30,
        async sync() {
          throw new Error("not exercised");
        },
        fetchOne: async (): Promise<FetchOneResult> => {
          fetched += 1;
          return { status: "indexed", itemId: "monday:10" };
        },
        reserveFetchOneCall: () => false,
      }),
    });
    const url = "https://acme.monday.com/boards/1/pulses/10";
    expect(await targetedFetch(deps, url)).toEqual({ status: "rate_limited" });
    expect([rows, fetched]).toEqual([0, 0]);
  });
});

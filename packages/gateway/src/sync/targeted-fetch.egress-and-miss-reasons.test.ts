import { describe, expect, test } from "bun:test";
import type { FetchableService } from "./fetch-host-boundary.ts";
import { targetedFetch } from "./targeted-fetch.ts";
import type { EgressRow } from "./testing/targeted-fetch.test-helpers.ts";
import { setupTargetedFetchTests } from "./testing/targeted-fetch.test-helpers.ts";
import type { FetchOneResult } from "./types.ts";

const { depsWith } = setupTargetedFetchTests();

describe("targetedFetch", () => {
  describe("egress append", () => {
    test("an egress append failure aborts BEFORE the outbound call", async () => {
      let called = false;
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        appendEgress: () => {
          throw new Error("ledger down");
        },
        syncable: {
          fetchOne: async () => {
            called = true;
            return { status: "not_found", reason: "absent" };
          },
        },
      });
      await expect(targetedFetch(deps, "https://github.com/o/r/pull/1")).rejects.toThrow(
        "ledger down",
      );
      expect(called).toBe(false);
    });

    test("exactly one sync egress row is appended before a successful fetch, keyed on the service id", async () => {
      const rows: EgressRow[] = [];
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        appendEgress: (r) => {
          rows.push(r);
          return undefined;
        },
        syncable: {
          fetchOne: async () => ({ status: "indexed", itemId: "github:o/r#1" }),
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1");
      expect(out).toEqual({ status: "indexed", itemId: "github:o/r#1" });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ destination: "github", sourceType: "sync" });
    });

    test("no egress row is appended when the connector has no fetchOne", async () => {
      const rows: EgressRow[] = [];
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        appendEgress: (r) => {
          rows.push(r);
          return undefined;
        },
        syncable: {},
      });
      await targetedFetch(deps, "https://github.com/o/r/pull/1");
      expect(rows).toHaveLength(0);
    });

    // CRITICAL 2: `unsupported_url` (e.g. a PR's "Files changed" tab, `/pull/7/files`) makes ZERO
    // outbound requests by contract — appending an `authorized` row for it is the exact
    // over-claim this fix removes. `urlIsSupported` false on BOTH the plain and query-stripped
    // canonical forms is what proves `fetchOne` would never even be reached — its own `called`
    // flag would stay false, but this test's fixture always returns `unsupported_url` regardless,
    // so `rows` is the only assertion doing real work here.
    test("no egress row is appended when the URL shape is unsupported (fetchOne never called)", async () => {
      const rows: EgressRow[] = [];
      let called = false;
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        urlIsSupported: () => false,
        appendEgress: (r) => {
          rows.push(r);
          return undefined;
        },
        syncable: {
          fetchOne: async () => {
            called = true;
            return { status: "unsupported_url" };
          },
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/7/files");
      expect(out).toEqual({ status: "unsupported_url" });
      expect(called).toBe(false);
      expect(rows).toHaveLength(0);
    });

    // The query-stripped retry form must ALSO be checked before deciding "unsupported" — a URL
    // that `urlIsSupported` rejects in its plain form but accepts once query-stripped must still
    // append (exactly once) and still let `fetchOneWithRetry` run its normal two-rung sequence.
    test("a URL unsupported in its plain form but supported query-stripped still appends and retries", async () => {
      const rows: EgressRow[] = [];
      let fetchOneCalls = 0;
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        urlIsSupported: (_service, u) => new URL(u).search === "",
        appendEgress: (r) => {
          rows.push(r);
          return undefined;
        },
        syncable: {
          fetchOne: async (_ctx, u): Promise<FetchOneResult> => {
            fetchOneCalls++;
            if (new URL(u).search !== "") {
              return { status: "unsupported_url" };
            }
            return { status: "indexed", itemId: "github:o/r#1" };
          },
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1?focusedCommentId=1");
      expect(out).toEqual({ status: "indexed", itemId: "github:o/r#1" });
      // rung 1 (query present) declines, rung 2 (query-stripped) succeeds — the normal
      // canonicalize+retry sequence, unaffected by the new pre-check.
      expect(fetchOneCalls).toBe(2);
      expect(rows).toHaveLength(1);
    });

    // MINOR fix (Task 11 review): the append moved to AFTER acquireWithinTimeout. Before this fix
    // a rate-limit timeout still recorded an `authorized` egress row for a call that
    // deterministically never reached `fetchOne` — a fabricated-egress bug in miniature, the same
    // shape as the CRITICAL over-count this same review round fixed for local-only syncables.
    test("no egress row is appended when the rate-limit acquire times out — fetchOne never runs, so nothing to record", async () => {
      const rows: EgressRow[] = [];
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        appendEgress: (r) => {
          rows.push(r);
          return undefined;
        },
        tryAcquire: async () => false, // always saturated
        sleep: async () => {},
        syncable: {
          fetchOne: async () => ({ status: "indexed", itemId: "x" }),
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1");
      expect(out).toEqual({ status: "rate_limited" });
      expect(rows).toHaveLength(0);
    });
  });

  // Task 10: `reason` is now required on `not_found`, and `rate_limited` has two distinguishable
  // provenances that must never be conflated in the egress ledger.
  describe("required miss reason + rate_limited provenance", () => {
    test("the connector's reason reaches the outcome unchanged", async () => {
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        syncable: {
          fetchOne: async (): Promise<FetchOneResult> => ({
            status: "not_found",
            reason: "unauthorized",
          }),
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1");
      expect(out).toEqual({ status: "not_found", reason: "unauthorized" });
    });

    // The request DID leave the machine (fetchOne ran and the provider answered 429), so exactly
    // one egress row is correct here — this is the FIRST provenance of rate_limited.
    test("a provider 429 answers rate_limited WITH exactly one egress row appended", async () => {
      const rows: EgressRow[] = [];
      let fetched = false;
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        appendEgress: (r) => {
          rows.push(r);
          return undefined;
        },
        syncable: {
          fetchOne: async (): Promise<FetchOneResult> => {
            fetched = true;
            return { status: "rate_limited" };
          },
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1");
      expect(out).toEqual({ status: "rate_limited" });
      expect(rows).toHaveLength(1);
      // Ties the row to the outbound call it claims to record — the row alone doesn't prove
      // fetchOne actually ran.
      expect(fetched).toBe(true);
    });

    // `fetchOne` deterministically never runs past the acquire timeout, so claiming egress here
    // would over-claim — this is the SECOND provenance of rate_limited, and it must append
    // NOTHING, unlike the provider-429 case above.
    test("an acquire timeout answers rate_limited with NO egress row and no fetch", async () => {
      const rows: EgressRow[] = [];
      let fetched = false;
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        tryAcquire: async () => false, // always saturated
        sleep: async () => {},
        appendEgress: (r) => {
          rows.push(r);
          return undefined;
        },
        syncable: {
          fetchOne: async (): Promise<FetchOneResult> => {
            fetched = true;
            return { status: "rate_limited" };
          },
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1");
      expect(out).toEqual({ status: "rate_limited" });
      expect(rows).toEqual([]);
      // Asserting the absent row is not enough on its own: a future change that called `fetchOne`
      // after a failed acquire while skipping the append would still satisfy `rows == []`, and that
      // is outbound traffic with no I29 egress row. Pin the no-call directly. The sibling
      // provider-429 test makes the mirror-image assertion (`fetched === true` WITH one row), so the
      // two provenances of `rate_limited` cannot quietly merge.
      expect(fetched).toBe(false);
    });
  });
});

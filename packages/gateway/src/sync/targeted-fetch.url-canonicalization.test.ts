import { describe, expect, test } from "bun:test";
import type { FetchableService } from "./fetch-host-boundary.ts";
import { targetedFetch } from "./targeted-fetch.ts";
import type { EgressRow } from "./testing/targeted-fetch.test-helpers.ts";
import { setupTargetedFetchTests } from "./testing/targeted-fetch.test-helpers.ts";
import type { FetchOneResult } from "./types.ts";

const { depsWith } = setupTargetedFetchTests();

describe("targetedFetch", () => {
  // Requirement B: pin https: before fetching.
  describe("scheme pinning", () => {
    test("an http: URL is rejected when the service has no self-hosted http origin", async () => {
      let called = false;
      const rows: EgressRow[] = [];
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        httpOriginFor: () => null,
        appendEgress: (r) => {
          rows.push(r);
          return undefined;
        },
        syncable: {
          fetchOne: async () => {
            called = true;
            return { status: "indexed", itemId: "x" };
          },
        },
      });
      const out = await targetedFetch(deps, "http://github.com/o/r/pull/1");
      expect(out).toEqual({ status: "unsupported_url" });
      expect(called).toBe(false);
      // MINOR 7: proves the scheme gate also runs before any egress row, not merely before
      // fetchOne.
      expect(rows).toHaveLength(0);
    });

    test("an http: URL is accepted when it matches the service's own self-hosted origin exactly", async () => {
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["jenkins.internal", "jenkins"]]),
        httpOriginFor: (service) => (service === "jenkins" ? "http://jenkins.internal" : null),
        syncable: {
          fetchOne: async (_ctx, url) => ({
            status: "indexed",
            itemId: `jenkins:${url}`,
          }),
        },
      });
      const out = await targetedFetch(deps, "http://jenkins.internal/job/x/1");
      expect(out).toEqual({ status: "indexed", itemId: "jenkins:http://jenkins.internal/job/x/1" });
    });

    test("an http: URL whose origin differs from the configured one (port mismatch) is rejected", async () => {
      let called = false;
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["jenkins.internal", "jenkins"]]),
        httpOriginFor: () => "http://jenkins.internal:8080",
        syncable: {
          fetchOne: async () => {
            called = true;
            return { status: "indexed", itemId: "x" };
          },
        },
      });
      const out = await targetedFetch(deps, "http://jenkins.internal/job/x/1");
      expect(out).toEqual({ status: "unsupported_url" });
      expect(called).toBe(false);
    });

    test("https: never needs the exception, regardless of httpOriginFor", async () => {
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        httpOriginFor: () => null,
        syncable: { fetchOne: async () => ({ status: "indexed", itemId: "x" }) },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1");
      expect(out).toEqual({ status: "indexed", itemId: "x" });
    });
  });

  // Requirement C: canonicalize before dispatch, retry once query-stripped.
  describe("canonicalize + retry", () => {
    test("a fragment URL resolves via canonicalizeUrl alone — exactly one fetchOne call", async () => {
      let calls = 0;
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        syncable: {
          fetchOne: async (_ctx, url): Promise<FetchOneResult> => {
            calls++;
            const u = new URL(url);
            if (u.search !== "") {
              return { status: "unsupported_url" };
            }
            return { status: "indexed", itemId: "github:o/r#1" };
          },
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1#note_123");
      expect(out).toEqual({ status: "indexed", itemId: "github:o/r#1" });
      expect(calls).toBe(1);
    });

    test("a non-tracking query URL fails rung 1 and succeeds rung 2 — exactly one network attempt", async () => {
      let fetchOneCalls = 0;
      let networkCalls = 0;
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        syncable: {
          fetchOne: async (_ctx, url): Promise<FetchOneResult> => {
            fetchOneCalls++;
            const u = new URL(url);
            if (u.search !== "") {
              // The regex rejects before any outbound call — no network attempt here.
              return { status: "unsupported_url" };
            }
            networkCalls++;
            return { status: "indexed", itemId: "github:o/r#1" };
          },
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1?focusedCommentId=1");
      expect(out).toEqual({ status: "indexed", itemId: "github:o/r#1" });
      expect(fetchOneCalls).toBe(2);
      expect(networkCalls).toBe(1);
    });

    test("both rungs unsupported_url surfaces unsupported_url without a third attempt", async () => {
      let calls = 0;
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        syncable: {
          fetchOne: async (): Promise<FetchOneResult> => {
            calls++;
            return { status: "unsupported_url" };
          },
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1?focusedCommentId=1");
      expect(out).toEqual({ status: "unsupported_url" });
      expect(calls).toBe(2);
    });

    // MINOR 6: rung 1's URL already has nothing left to strip (no query at all), so the
    // `stripped === canonicalUrl` short-circuit inside `fetchOneWithRetry` must fire and skip a
    // pointless, identical second call.
    test("a query-less unsupported_url short-circuits — no second, identical fetchOne call", async () => {
      let calls = 0;
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        syncable: {
          fetchOne: async (): Promise<FetchOneResult> => {
            calls++;
            // Rejects for a reason unrelated to the query string (there isn't one) — models a
            // malformed-path rejection.
            return { status: "unsupported_url" };
          },
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1");
      expect(out).toEqual({ status: "unsupported_url" });
      expect(calls).toBe(1);
    });

    test("not_found is never retried, even though a query remains to strip", async () => {
      let calls = 0;
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        syncable: {
          fetchOne: async (): Promise<FetchOneResult> => {
            calls++;
            return { status: "not_found", reason: "absent" };
          },
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1?focusedCommentId=1");
      expect(out).toEqual({ status: "not_found", reason: "absent" });
      expect(calls).toBe(1);
    });

    test("a trailing slash resolves via canonicalizeUrl alone", async () => {
      let calls = 0;
      const deps = depsWith({
        hostMap: new Map<string, FetchableService>([["github.com", "github"]]),
        syncable: {
          fetchOne: async (_ctx, url): Promise<FetchOneResult> => {
            calls++;
            if (url.endsWith("/")) {
              return { status: "unsupported_url" };
            }
            return { status: "indexed", itemId: "github:o/r#1" };
          },
        },
      });
      const out = await targetedFetch(deps, "https://github.com/o/r/pull/1/");
      expect(out).toEqual({ status: "indexed", itemId: "github:o/r#1" });
      expect(calls).toBe(1);
    });
  });
});

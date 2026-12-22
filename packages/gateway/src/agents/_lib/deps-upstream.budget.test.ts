// I66 / U4: the reader's budget, its 5-call cap and one call per (repository, version) pair.
import { describe, expect, test } from "bun:test";
import type { ActionResult } from "../../engine/types.ts";
import { fake, gapCode, issue, live, one, URL_OK } from "./deps-upstream.test-helpers.ts";
import { DEPS_UPSTREAM_GAPS, readUpstreamIssues } from "./deps-upstream.ts";

describe("budget, cap and pairs", () => {
  test("a reply after the deadline is ignored: timeout, and the late reply changes nothing", async () => {
    let release: (() => void) | undefined;
    const late = new Promise<void>((r) => {
      release = r;
    });
    const { deps, calls } = fake({
      deadlineMs: 30,
      reply: async () => {
        await late;
        return { status: "ok", result: { total_count: 9, items: [issue(1, "late")] } };
      },
    });
    const started = Date.now();
    const o = await one(deps, URL_OK);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(o).toEqual({ kind: "gap", code: "timeout", reason: DEPS_UPSTREAM_GAPS.timeout });
    release?.();
    await late;
    expect(o.kind).toBe("gap");
    expect(calls).toHaveLength(1);
  });

  test("a late failure is ignored, never unhandled", async () => {
    const { deps } = fake({
      deadlineMs: 10,
      reply: () => new Promise((_, reject) => setTimeout(() => reject(new Error("late boom")), 40)),
    });
    expect(gapCode(await one(deps, URL_OK))).toBe("timeout");
    await new Promise((r) => setTimeout(r, 60));
  });

  test("a spent budget makes no call", async () => {
    const { deps, calls } = fake({ now: () => 20_000, deadlineMs: 15_000 });
    expect(gapCode(await one(deps, URL_OK))).toBe("budget");
    expect(calls).toHaveLength(0);
  });

  test("each read gets at most 8 s of what is left", async () => {
    const waits: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const spy = ((fn: () => void, ms?: number) => {
      waits.push(ms ?? 0);
      return realSetTimeout(fn, 0);
    }) as typeof setTimeout;
    globalThis.setTimeout = spy;
    try {
      const never = () => new Promise<ActionResult>(() => {});
      await one(fake({ deadlineMs: 60_000, reply: never }).deps, URL_OK);
      await one(fake({ now: () => 14_000, deadlineMs: 15_000, reply: never }).deps, URL_OK);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    expect(waits).toEqual([8_000, 1_000]);
  });

  test("one call per distinct (repository, version) pair; at most five; the rest 'not searched (cap 5)'", async () => {
    const { deps, calls } = fake({});
    const reqs = [
      { sourceRepoUrl: "https://github.com/a/one", to: "1.0.0" },
      { sourceRepoUrl: "https://github.com/A/One", to: "1.0.0" },
      { sourceRepoUrl: "https://github.com/a/one.git", to: "1.0.0" },
      { sourceRepoUrl: "https://github.com/a/one", to: "1.0.1" },
      { sourceRepoUrl: "https://github.com/a/two", to: "1.0.0" },
      { sourceRepoUrl: "https://evil.com/x/y", to: "1.0.0" },
      { sourceRepoUrl: "https://github.com/a/three", to: "1.0.0" },
      { sourceRepoUrl: "https://github.com/a/four", to: "1.0.0" },
      { sourceRepoUrl: "https://github.com/a/five", to: "1.0.0" },
      { sourceRepoUrl: "https://github.com/a/six", to: "1.0.0" },
      { sourceRepoUrl: "https://github.com/a/one", to: "1.0.0" },
    ];
    const out = await readUpstreamIssues(reqs, live(deps));
    expect(calls).toHaveLength(5);
    expect(out.map(gapCode)).toEqual([
      "fetched",
      "fetched",
      "fetched",
      "fetched",
      "fetched",
      "bad_source_repo",
      "fetched",
      "fetched",
      "cap",
      "cap",
      "fetched",
    ]);
    expect(out[1]).toBe(out[0]);
    expect(DEPS_UPSTREAM_GAPS.cap).toBe("not searched (cap 5)");
  });
});

test("a missing tool (no connector, or one too old to have issue search) is one honest fixed reason", async () => {
  const { deps } = fake({
    reply: async () => {
      throw new Error("Tool not found");
    },
  });
  expect(await one(deps, URL_OK)).toEqual({
    kind: "gap",
    code: "no_connector",
    reason:
      "the GitHub connector is not connected, or is too old to have issue search; it was not searched",
  });
});

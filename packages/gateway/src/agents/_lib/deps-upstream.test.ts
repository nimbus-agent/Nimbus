// I66 / U4: the deps-update upstream reader. Every hostile repository or version is refused with a fixed reason and
// NO call; a reply is shape-checked and rendered as titles only, linked to URLs rebuilt here; the deadline, the late
// reply, the 5-call cap and one call per pair hold.
import { describe, expect, test } from "bun:test";

import type { ActionResult, PlannedAction } from "../../engine/types.ts";
import {
  DEPS_UPSTREAM_GAPS,
  type DepsUpstreamDeps,
  type DepsUpstreamOutcome,
  parseGithubSourceRepo,
  readUpstreamIssues,
} from "./deps-upstream.ts";

const URL_OK = "https://github.com/lodash/lodash";

function issue(n: number, title: string, extra: Record<string, unknown> = {}) {
  return {
    number: n,
    title,
    state: "open",
    html_url: `https://evil.example/${n}`,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-02T00:00:00Z",
    comments: 0,
    labels: [],
    ...extra,
  };
}

function fake(opts: {
  readonly reply?: (a: PlannedAction) => Promise<ActionResult>;
  readonly dotcom?: () => Promise<boolean>;
  readonly own?: readonly string[];
  readonly now?: () => number;
  readonly deadlineMs?: number;
}): { deps: DepsUpstreamDeps; calls: PlannedAction[]; dotcomAsks: number[] } {
  const calls: PlannedAction[] = [];
  const dotcomAsks: number[] = [];
  const deps: DepsUpstreamDeps = {
    execute: async (a) => {
      calls.push(a);
      return (
        opts.reply?.(a) ??
        Promise.resolve({
          status: "ok",
          result: { total_count: 0, incomplete_results: false, items: [] },
        })
      );
    },
    githubIsDotcom: async () => {
      dotcomAsks.push(1);
      return opts.dotcom === undefined ? true : opts.dotcom();
    },
    ownRepos: () => new Set(opts.own ?? []),
    nowMs: opts.now ?? (() => 0),
    deadlineMs: opts.deadlineMs ?? 15_000,
  };
  return { deps, calls, dotcomAsks };
}

const live = (deps: DepsUpstreamDeps) => ({ mode: "live" as const, deps });
const one = async (deps: DepsUpstreamDeps, sourceRepoUrl: string | null, to = "4.17.21") =>
  (await readUpstreamIssues([{ sourceRepoUrl, to }], live(deps)))[0] as DepsUpstreamOutcome;
const gapCode = (o: DepsUpstreamOutcome): string => (o.kind === "gap" ? o.code : "fetched");

describe("re-validation: each refusal is a fixed reason and makes no call", () => {
  test("hostile source repository URLs", async () => {
    const hostile = [
      "https://github.com.evil.com/a/b",
      "https://evil.com/github.com/a/b",
      "http://github.com/a/b",
      "https://user:pw@github.com/a/b",
      "https://user@github.com/a/b",
      "https://github.com:443/a/b",
      "https://github.com:8443/a/b",
      "https://github.com/a/b/c",
      "https://github.com/a/b/",
      "https://github.com/../a/b",
      "https://github.com/a/../b/c",
      "https://github.com/a/b?q=1",
      "https://github.com/a/b#x",
      "https://GitHub.com/a/b",
      " https://github.com/a/b",
      "https://github.com/a",
      "https://github.com/a/b%2Fc",
      "https://github.com/a/b c",
      "https://redirect.github.com/a/b",
      "github.com/a/b",
      "javascript:alert(1)",
      "",
    ];
    for (const url of hostile) {
      const { deps, calls } = fake({});
      const o = await one(deps, url);
      expect(gapCode(o), url).toBe("bad_source_repo");
      expect(o.kind === "gap" && o.reason).toBe(DEPS_UPSTREAM_GAPS.bad_source_repo);
      expect(calls, url).toHaveLength(0);
    }
  });

  test("a trailing .git is stripped; the exact form is accepted", () => {
    expect(parseGithubSourceRepo("https://github.com/a/b.git")).toEqual({ owner: "a", repo: "b" });
    expect(parseGithubSourceRepo("https://github.com/Owner_1/re.po-2")).toEqual({
      owner: "Owner_1",
      repo: "re.po-2",
    });
  });

  test("no source repository", async () => {
    const { deps, calls } = fake({});
    expect(gapCode(await one(deps, null))).toBe("no_source_repo");
    expect(calls).toHaveLength(0);
  });

  test("one of the owner's own repositories, whatever its case", async () => {
    const { deps, calls } = fake({ own: ["acme/pay"] });
    for (const url of [
      "https://github.com/acme/pay",
      "https://github.com/ACME/Pay",
      "https://github.com/Acme/pay.git",
    ]) {
      expect(gapCode(await one(deps, url)), url).toBe("own_repo");
    }
    expect(calls).toHaveLength(0);
  });

  test("a GHES or unreadable GitHub base, or a throwing check: refused", async () => {
    for (const dotcom of [
      async () => false,
      async () => Promise.reject(new Error("vault locked")),
    ]) {
      const { deps, calls } = fake({ dotcom });
      expect(gapCode(await one(deps, URL_OK))).toBe("not_dotcom");
      expect(calls).toHaveLength(0);
    }
  });

  test("the GitHub base is read once per invocation", async () => {
    const { deps, dotcomAsks } = fake({});
    await readUpstreamIssues(
      [
        { sourceRepoUrl: URL_OK, to: "1.0.0" },
        { sourceRepoUrl: "https://github.com/a/b", to: "2.0.0" },
      ],
      live(deps),
    );
    expect(dotcomAsks).toHaveLength(1);
  });

  test("a version that is not one plain token", async () => {
    const bad = [
      "",
      "1.2.3 beta",
      '1.2"3',
      "1.2'3",
      "a".repeat(65),
      "1".repeat(200),
      "1.2.3 repo:evil/x",
      "repo:evil/x",
      "is:closed",
      ">= 2, < 3",
      "~> 3.1",
      "^1.2.3",
      "1.2.3\n",
      "1.2.3\\",
      "-1.0",
      ".1.0",
      "1.0‮",
    ];
    for (const to of bad) {
      const { deps, calls } = fake({});
      expect(gapCode(await one(deps, URL_OK, to)), JSON.stringify(to)).toBe("bad_version");
      expect(calls).toHaveLength(0);
    }
    for (const to of ["v1.2.3", "1.2.3-rc.1", "1.0.0+build.5", "2.0.0b1", "1_2", "a".repeat(64)]) {
      const { deps, calls } = fake({});
      expect(gapCode(await one(deps, URL_OK, to)), to).toBe("fetched");
      expect(calls).toHaveLength(1);
    }
  });

  test("offline, demo and an unbound reader make no call and say so", async () => {
    for (const mode of ["offline", "demo", "unavailable"] as const) {
      const out = await readUpstreamIssues([{ sourceRepoUrl: URL_OK, to: "1.0.0" }], { mode });
      expect(out).toEqual([{ kind: "gap", code: mode, reason: DEPS_UPSTREAM_GAPS[mode] }]);
    }
  });
});

describe("the read", () => {
  test("is one github.deps.read action naming the issue search, with the G15 input", async () => {
    const { deps, calls } = fake({});
    await one(deps, "https://github.com/LoDash/lodash.git", "v4.17.21");
    expect(calls).toEqual([
      {
        type: "github.deps.read",
        payload: {
          mcpToolId: "github_github_issue_search",
          input: { owner: "LoDash", repo: "lodash", text: "v4.17.21", state: "open", perPage: 10 },
        },
      },
    ]);
  });

  test("a gate refusal (an org policy that asks for approval) is the fixed policy reason", async () => {
    const { deps } = fake({ reply: async () => ({ status: "rejected", reason: "declined" }) });
    const o = await one(deps, URL_OK);
    expect(o).toEqual({ kind: "gap", code: "policy", reason: DEPS_UPSTREAM_GAPS.policy });
    expect(DEPS_UPSTREAM_GAPS.policy).toBe(
      "the upstream read needs approval under your org policy; it was not made",
    );
  });

  test("a thrown executor is a fixed reason, never its message", async () => {
    const cases: [string, string][] = [
      ["Tool not found", "no_connector"],
      ["GitHub API rate limit exceeded for 1.2.3.4", "rate_limited"],
      ["HTTP 429", "rate_limited"],
      ["ECONNRESET secret-token-xyz", "failed"],
    ];
    for (const [msg, code] of cases) {
      const { deps } = fake({
        reply: async () => {
          throw new Error(msg);
        },
      });
      const o = await one(deps, URL_OK);
      expect(gapCode(o), msg).toBe(code);
      expect(JSON.stringify(o)).not.toContain("secret-token");
    }
  });

  test("a synchronous throw is caught too", async () => {
    const { deps } = fake({});
    const throwing: DepsUpstreamDeps = {
      ...deps,
      execute: () => {
        throw new Error("boom");
      },
    };
    expect(gapCode(await one(throwing, URL_OK))).toBe("failed");
  });

  test("an isError tool reply naming a rate limit is rate_limited; other error text is failed", async () => {
    for (const [text, code] of [
      ["API rate limit exceeded", "rate_limited"],
      ["Not Found", "failed"],
    ] as const) {
      const { deps } = fake({
        reply: async () => ({
          status: "ok",
          result: { isError: true, content: [{ type: "text", text }] },
        }),
      });
      expect(gapCode(await one(deps, URL_OK)), text).toBe(code);
    }
  });
});

describe("the reply is shape-checked", () => {
  const bad: unknown[] = [
    null,
    "a string",
    [],
    42,
    {},
    { items: [] },
    { total_count: -1, items: [] },
    { total_count: 1.5, items: [] },
    { total_count: "3", items: [] },
    { total_count: 1, items: "x" },
    { total_count: 1, items: [{ number: 1, title: "t", state: "open" }] },
    { total_count: 1, items: [{ number: "1", title: "t", state: "open", updated_at: "x" }] },
    { total_count: 1, items: [{ number: 0, title: "t", state: "open", updated_at: "x" }] },
    { total_count: 1, items: [{ number: 1, title: 7, state: "open", updated_at: "x" }] },
    { total_count: 1, items: [issue(1, "ok"), "not an object"] },
    { content: [{ type: "text", text: "not json" }] },
    { content: [{ type: "text", text: '"just a string"' }] },
  ];
  test("anything else is 'upstream answer not understood'", async () => {
    for (const result of bad) {
      const { deps } = fake({ reply: async () => ({ status: "ok", result }) });
      const o = await one(deps, URL_OK);
      expect(o, JSON.stringify(result)).toEqual({
        kind: "gap",
        code: "not_understood",
        reason: "upstream answer not understood",
      });
    }
  });

  test("an MCP text envelope is unwrapped", async () => {
    const body = {
      total_count: 1,
      incomplete_results: false,
      items: [issue(7, "Crash on 4.17.21")],
    };
    const { deps } = fake({
      reply: async () => ({
        status: "ok",
        result: { content: [{ type: "text", text: JSON.stringify(body) }] },
      }),
    });
    const o = await one(deps, URL_OK);
    expect(o.kind === "fetched" && o.issues.map((i) => i.number)).toEqual([7]);
  });
});

describe("rendering: titles only, hardened once, links rebuilt", () => {
  test("hostile titles are inert; the href is ours, never html_url", async () => {
    const hostile = [
      "Line one\nLine two\r\n# Heading",
      "Bad [link](javascript:alert(1)) here",
      "`code` and ``more``",
      "rtl ‮ evil ​ zero-width",
      "x".repeat(200),
      "Escaped \\] bracket",
    ];
    const { deps } = fake({
      reply: async () => ({
        status: "ok",
        result: {
          total_count: 37,
          incomplete_results: false,
          items: hostile.map((t, i) => issue(i + 1, t, { body: "SECRET BODY" })),
        },
      }),
    });
    const o = await one(deps, "https://github.com/acme/lib", "1.2.3");
    if (o.kind !== "fetched") throw new Error(`expected fetched, got ${JSON.stringify(o)}`);
    expect(o.totalCount).toBe(37);
    expect(o.summary).toBe("37 open issues mention 1.2.3; showing 6");
    expect(JSON.stringify(o)).not.toContain("SECRET BODY");
    expect(JSON.stringify(o)).not.toContain("evil.example");
    for (const [i, it] of o.issues.entries()) {
      expect(it.href).toBe(`https://github.com/acme/lib/issues/${i + 1}`);
      expect(it.titleMarkdown.endsWith(`](${it.href})`)).toBe(true);
      expect(it.titleMarkdown).not.toMatch(/[\n\r‮​`]/);
      // Exactly one link per title: the text cannot close the link early or open another.
      const text = it.titleMarkdown.slice(1, it.titleMarkdown.lastIndexOf("]("));
      expect(text).not.toMatch(/(?<!\\)[[\]]/);
    }
    expect(o.issues[1]?.titleMarkdown).toBe(
      "[Bad \\[link\\](javascript:alert(1)) here](https://github.com/acme/lib/issues/2)",
    );
    // Escaped once: a backslash in the title is doubled once, not twice.
    expect(o.issues[5]?.titleMarkdown).toBe(
      "[Escaped \\\\\\] bracket](https://github.com/acme/lib/issues/6)",
    );
    // Capped at 120 characters before the link is built.
    const long = o.issues[4]?.titleMarkdown ?? "";
    expect(long.slice(1, long.indexOf("]("))).toBe(`${"x".repeat(120)}…`);
  });

  test("at most ten issues are shown; GitHub's count is kept", async () => {
    const { deps } = fake({
      reply: async () => ({
        status: "ok",
        result: {
          total_count: 1,
          items: Array.from({ length: 12 }, (_, i) => issue(i + 1, `t${i}`)),
        },
      }),
    });
    const o = await one(deps, URL_OK, "1.0.0");
    if (o.kind !== "fetched") throw new Error("expected fetched");
    expect(o.issues).toHaveLength(10);
    expect(o.summary).toBe("1 open issue mentions 1.0.0; showing 10");
  });
});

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

// Review focus 4: nothing in the brief can inject Markdown structure, a link, HTML or an invisible character from a
// bot PR's text, an upstream issue title, an owner label, a path or an advisory id. One hostile string goes into EVERY
// untrusted field at once (the upstream title through the real reader), then into each field alone.
import { describe, expect, test } from "bun:test";

import {
  buildDepsUpdateFixture,
  DEPS_BUMP,
  DEPS_FINDING,
  DEPS_PR,
} from "../__fixtures__/deps-brief-fixture.ts";
import { depsGapNote } from "../deps-brief.ts";
import type { DepsBumpAssessment, DepsPrAssessment, DepsUpdateBrief } from "../deps-types.ts";
import { fake, issue, live, URL_OK } from "../deps-upstream.test-helpers.ts";
import { type DepsUpstreamOutcome, readUpstreamIssues } from "../deps-upstream.ts";
import { renderDepsUpdate } from "./deps-update.ts";

const HOSTILE = [
  "x\n## Injected\r\n# Title",
  "\u202E\u2066bidi\u2069\u200B",
  "[a](javascript:alert(1)) ](javascript:x) \\](javascript:y)",
  "`code` ``x``",
  "<script>alert(1)</script> <img src=x onerror=y> &#8238; &lt;",
  "  ",
  "y".repeat(600),
].join(" ");

const ISSUE_URL = "https://github.com/lodash/lodash/issues/5";

async function hostileUpstream(): Promise<DepsUpstreamOutcome> {
  const { deps } = fake({
    reply: async () => ({
      status: "ok",
      result: {
        total_count: 1,
        incomplete_results: false,
        items: [issue(5, HOSTILE, { updated_at: HOSTILE })],
      },
    }),
  });
  const [o] = await readUpstreamIssues([{ sourceRepoUrl: URL_OK, to: "4.17.21" }], live(deps));
  if (o === undefined || o.kind !== "fetched") throw new Error("expected a fetched outcome");
  return o;
}

function hostileBump(upstream: DepsUpstreamOutcome): DepsBumpAssessment {
  const past = DEPS_BUMP.history.past[0];
  if (past === undefined) throw new Error("fixture");
  const f = {
    ...DEPS_FINDING,
    advisoryIds: [HOSTILE, HOSTILE],
    severity: HOSTILE,
  };
  return {
    ...DEPS_BUMP,
    bump: {
      ...DEPS_BUMP.bump,
      package: HOSTILE,
      ecosystem: HOSTILE,
      from: HOSTILE,
      to: HOSTILE,
      manifestPath: HOSTILE,
      bot: HOSTILE,
    },
    imports: {
      status: "searched",
      scope: "all_roots",
      files: [{ repoRoot: HOSTILE, path: HOSTILE, owner: HOSTILE }],
      total: 1,
      partial: false,
      declaredIn: [],
      declaredInPartial: false,
      linkedRootsHaveImportData: false,
    },
    fixes: { ...DEPS_BUMP.fixes, ...{ fixed: [f], notFixed: [f] } } as DepsBumpAssessment["fixes"],
    target: {
      status: "matched",
      findings: [f],
      notComparable: 0,
      toComparable: true,
      complete: true,
    },
    history: {
      past: [
        {
          ...past,
          repo: HOSTILE,
          title: HOSTILE,
          from: HOSTILE,
          to: HOSTILE,
          reverts: [{ number: 9, title: HOSTILE }],
          incidents: [{ service: HOSTILE, title: HOSTILE, openedAtMs: 0 }],
          owningServices: [HOSTILE],
        },
      ],
      total: 1,
      totalIsLowerBound: false,
    },
    upstream,
  };
}

function hostilePr(upstream: DepsUpstreamOutcome, url: string | null): DepsPrAssessment {
  return {
    ...DEPS_PR,
    repo: HOSTILE,
    title: HOSTILE,
    url,
    bot: HOSTILE,
    bumps: [hostileBump(upstream)],
  };
}

function hostileBrief(upstream: DepsUpstreamOutcome, prUrl: string | null): DepsUpdateBrief {
  return buildDepsUpdateFixture({
    scope: { pkg: HOSTILE, service: HOSTILE, matched: 1, assessed: 1, repos: [HOSTILE] },
    prs: [hostilePr(upstream, prUrl)],
    gaps: [
      depsGapNote({ code: "pr_unparsed", reason: "r", subject: HOSTILE, count: 2 }),
      { category: "missing_relation_emit", detail: "GAP-DETAIL-SENTINEL" },
    ],
  });
}

const EXPECTED_HEADINGS = [
  "# Dependency updates",
  "## Verdict",
  "## Pull requests",
  "## Verdict facts",
  "## Gaps",
];

/** Every live `[text](target)` link's target (a `]` not escaped by a backslash, then `(`). */
function linkTargets(md: string): string[] {
  return [...md.matchAll(/(?<!\\)\]\(([^)\s]*)\)/g)].map((m) => m[1] ?? "");
}

function assertInert(md: string, allowedLinks: readonly string[]): void {
  const headings = md.split("\n").filter((l) => /^\s{0,3}#/.test(l));
  expect(headings.map((h) => h.split(" · ")[0])).toEqual(EXPECTED_HEADINGS);
  expect(md).not.toMatch(/^\s*(?:=+|-{3,})\s*$/m);
  expect(linkTargets(md).sort()).toEqual([...allowedLinks].sort());
  // Raw control, format and line/paragraph separator characters: none but the newlines we write.
  expect(md.replaceAll("\n", "")).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
  expect(md).not.toContain("`");
  // HTML and entities are backslash-escaped: no `<` or `&` that a Markdown renderer would read as markup.
  expect(md).not.toMatch(/(?<!\\)[<&]/);
  // Every field is capped: the 600-character run never survives whole.
  expect(md).not.toContain("y".repeat(200));
}

describe("hostile strings in every untrusted field", () => {
  test("all fields at once: no extra heading, only our links, nothing raw", async () => {
    const upstream = await hostileUpstream();
    const md = renderDepsUpdate(hostileBrief(upstream, DEPS_PR.url));
    assertInert(md, [DEPS_PR.url ?? "", ISSUE_URL]);
    expect(md).toContain("GAP-DETAIL-SENTINEL");
  });

  test("a javascript: or data: PR url renders the title plain, with no link at all", async () => {
    const upstream = await hostileUpstream();
    for (const url of ["javascript:alert(1)", "data:text/html,<script>x</script>", "not a url"]) {
      const md = renderDepsUpdate(hostileBrief(upstream, url));
      assertInert(md, [ISSUE_URL]);
    }
  });

  test("a hostile url cannot close the link it is placed in", async () => {
    const upstream = await hostileUpstream();
    const md = renderDepsUpdate(
      hostileBrief(upstream, "https://github.com/acme/pay/pull/1) [x](javascript:alert(1)"),
    );
    for (const t of linkTargets(md)) expect(t.startsWith("https://")).toBe(true);
    expect(linkTargets(md)).toHaveLength(2);
  });

  test("each field alone is hardened (no field relies on a neighbour)", () => {
    const one = (brief: DepsUpdateBrief) => {
      const md = renderDepsUpdate(brief);
      expect(md).not.toContain("\n## Injected");
      expect(md).not.toContain("\u202E");
      expect(md).not.toMatch(/(?<!\\)<script/);
      expect(md).not.toContain("y".repeat(200));
    };
    const bumpWith = (b: Partial<DepsBumpAssessment["bump"]>) =>
      buildDepsUpdateFixture({
        prs: [{ ...DEPS_PR, bumps: [{ ...DEPS_BUMP, bump: { ...DEPS_BUMP.bump, ...b } }] }],
      });
    for (const k of ["package", "ecosystem", "from", "to", "manifestPath"] as const) {
      one(bumpWith({ [k]: HOSTILE }));
    }
    for (const k of ["repo", "title", "bot"] as const) {
      one(buildDepsUpdateFixture({ prs: [{ ...DEPS_PR, [k]: HOSTILE }] }));
    }
    for (const k of ["pkg", "service"] as const) {
      one(
        buildDepsUpdateFixture({
          scope: { ...buildDepsUpdateFixture().scope, [k]: HOSTILE, repos: [HOSTILE] },
        }),
      );
    }
    one(
      buildDepsUpdateFixture({
        gaps: [depsGapNote({ code: "budget", reason: "r", subject: HOSTILE, count: null })],
      }),
    );
  });
});

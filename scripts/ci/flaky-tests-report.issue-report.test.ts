import { describe, expect, test } from "bun:test";
import {
  aggregateFlakyTests,
  type FlakyRow,
  ISSUE_TITLE,
  type LegResult,
  parseArgs,
  planIssueAction,
  type ReportContext,
  renderCloseComment,
  renderIssueBody,
  TOP_ROWS,
} from "./flaky-tests-report.ts";

// ── aggregateFlakyTests ────────────────────────────────────────────────────────────────────────

function obs(name: string, file?: string, failureType?: string) {
  return {
    format: file === undefined ? ("legacy" as const) : ("structured" as const),
    file,
    line: file === undefined ? undefined : 10,
    name,
    failureType,
  };
}

let jobSeq = 0;
function leg(
  at: string,
  tests: ReturnType<typeof obs>[],
  opts: { leg?: string; event?: "pull_request" | "push" } = {},
): LegResult {
  jobSeq += 1;
  return {
    url: `https://github.com/o/r/actions/runs/1/job/${String(jobSeq)}`,
    leg: opts.leg ?? "windows-2025, 2/2",
    event: opts.event ?? "pull_request",
    runCreatedAt: at,
    retried: true,
    masked: true,
    unverified: 0,
    tests,
  };
}

describe("aggregateFlakyTests", () => {
  const A = obs("a > times out", "pkg/a.test.ts", "TimeoutError");
  const B = obs("b > flips", "pkg/b.test.ts", "AssertionError");

  test("one row per test: leg runs, the PR/push split, legs, and first/last seen", () => {
    const rows = aggregateFlakyTests([
      leg("2026-10-12T10:00:00Z", [A]),
      leg("2026-10-16T10:00:00Z", [A, B], { leg: "windows-2025 (push)", event: "push" }),
      leg("2026-10-14T10:00:00Z", [A], { leg: "macos-15" }),
    ]);
    const [a, b] = rows;
    expect(a).toMatchObject({
      name: "a > times out",
      file: "pkg/a.test.ts",
      jobs: 3,
      pullRequestJobs: 2,
      pushJobs: 1,
      firstSeen: "2026-10-12T10:00:00Z",
      lastSeen: "2026-10-16T10:00:00Z",
      failureTypes: ["TimeoutError"],
    });
    expect(a?.legs).toEqual([
      { leg: "macos-15", jobs: 1 },
      { leg: "windows-2025 (push)", jobs: 1 },
      { leg: "windows-2025, 2/2", jobs: 1 },
    ]);
    expect(b?.jobs).toBe(1);
  });

  test("sorts by leg runs, then by last seen, newest first", () => {
    const C = obs("c > newer", "pkg/c.test.ts");
    const rows = aggregateFlakyTests([
      leg("2026-10-11T00:00:00Z", [A]),
      leg("2026-10-12T00:00:00Z", [A]),
      leg("2026-10-13T00:00:00Z", [B]),
      leg("2026-10-15T00:00:00Z", [C]),
    ]);
    expect(rows.map((r) => r.name)).toEqual(["a > times out", "c > newer", "b > flips"]);
  });

  test("keeps the three newest example jobs", () => {
    const legs = [11, 12, 13, 14].map((d) => leg(`2026-10-${String(d)}T00:00:00Z`, [A]));
    const [row] = aggregateFlakyTests(legs);
    expect(row?.examples.map((e) => e.at)).toEqual([
      "2026-10-14T00:00:00Z",
      "2026-10-13T00:00:00Z",
      "2026-10-12T00:00:00Z",
    ]);
    expect(row?.examples[0]?.url).toBe(legs[3]?.url);
  });

  test("folds a legacy (no-file) row into the one structured row with the same name", () => {
    const legacyA = obs("a > times out");
    const rows = aggregateFlakyTests([
      leg("2026-10-11T00:00:00Z", [legacyA]),
      leg("2026-10-15T00:00:00Z", [A]),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ file: "pkg/a.test.ts", jobs: 2 });
    expect(rows[0]?.firstSeen).toBe("2026-10-11T00:00:00Z");
  });

  test("keeps a legacy row separate when two files have a test of that name", () => {
    const dupName = obs("shared > name", "pkg/one.test.ts");
    const dupName2 = obs("shared > name", "pkg/two.test.ts");
    const rows = aggregateFlakyTests([
      leg("2026-10-11T00:00:00Z", [obs("shared > name")]),
      leg("2026-10-12T00:00:00Z", [dupName]),
      leg("2026-10-13T00:00:00Z", [dupName2]),
    ]);
    expect(rows).toHaveLength(3);
    expect(rows.some((r) => r.file === undefined)).toBe(true);
  });

  test("a leg run counts a test once even if it was listed twice", () => {
    const [row] = aggregateFlakyTests([leg("2026-10-11T00:00:00Z", [A, A])]);
    expect(row?.jobs).toBe(1);
  });
});

// ── renderIssueBody ────────────────────────────────────────────────────────────────────────────

const CTX: ReportContext = {
  repo: "nimbus-agent/Nimbus",
  days: 7,
  since: "2026-10-10T05:41:00Z",
  until: "2026-10-17T05:41:00Z",
  runs: { pullRequest: 67, push: 32, skipped: 30 },
  legsRan: 260,
  legsRead: 250,
  legsRetried: 41,
  legsMasked: 33,
  legsFlaky: 3,
  unverified: 3,
  apiCalls: 312,
  runUrl: "https://github.com/nimbus-agent/Nimbus/actions/runs/99",
};

function row(name: string, overrides: Partial<FlakyRow> = {}): FlakyRow {
  return {
    file: "packages/gateway/test/a.test.ts",
    line: 42,
    name,
    failureTypes: ["TimeoutError"],
    jobs: 3,
    pullRequestJobs: 2,
    pushJobs: 1,
    legs: [
      { leg: "windows-2025, 2/2", jobs: 2 },
      { leg: "macos-15", jobs: 1 },
    ],
    firstSeen: "2026-10-11T08:00:00Z",
    lastSeen: "2026-10-16T09:30:00Z",
    examples: [
      {
        url: "https://github.com/nimbus-agent/Nimbus/actions/runs/1/job/2",
        at: "2026-10-16T09:30:00Z",
      },
    ],
    ...overrides,
  };
}

describe("renderIssueBody", () => {
  test("renders one table row per test, the file linked to its line and the name in a code span", () => {
    const body = renderIssueBody([row("toolgen.revoke > a saved tool does NOT come back")], CTX);
    expect(body).toContain(
      "| 1 | `toolgen.revoke > a saved tool does NOT come back`<br>`TimeoutError` | [`packages/gateway/test/a.test.ts:42`](https://github.com/nimbus-agent/Nimbus/blob/main/packages/gateway/test/a.test.ts#L42) | 3 | 2 / 1 | `windows-2025, 2/2` ×2<br>`macos-15` ×1 | 2026-10-16 | 2026-10-11 | [10-16](https://github.com/nimbus-agent/Nimbus/actions/runs/1/job/2) |",
    );
    expect(body).toContain("**1 flaky test** across 3 leg runs.");
  });

  test("a test with no known file shows a dash, not a broken link", () => {
    const body = renderIssueBody(
      [row("legacy > test", { file: undefined, line: undefined, failureTypes: [] })],
      CTX,
    );
    expect(body).toContain("| 1 | `legacy > test` | — | 3 |");
  });

  test("escapes pipes and backticks so a test name cannot break the table", () => {
    const body = renderIssueBody([row("a | b `c`")], CTX);
    // GFM strips ONE space from each end of a code span, so the padding must be on both sides.
    expect(body).toContain("| 1 | `` a \\| b `c` ``<br>");
  });

  test("shows the top 40 rows and says how many more there are", () => {
    const rows = Array.from({ length: TOP_ROWS + 5 }, (_, i) => row(`t${String(i)}`));
    const body = renderIssueBody(rows, CTX);
    expect(body).toContain(`| ${String(TOP_ROWS)} | \`t${String(TOP_ROWS - 1)}\``);
    expect(body).not.toContain(`\`t${String(TOP_ROWS)}\``);
    expect(body).toContain("Showing the top 40; 5 more are not listed.");
  });

  test("stays under GitHub's 65,536-character issue-body limit", () => {
    const rows = Array.from({ length: TOP_ROWS }, (_, i) => row(`${"x".repeat(3000)}${String(i)}`));
    const body = renderIssueBody(rows, CTX);
    expect(body.length).toBeLessThanOrEqual(65_536);
    expect(body).toContain("more are not listed");
  });

  test("the footer states the window, the scan, the counting rule, the cap and the run", () => {
    const body = renderIssueBody([row("x")], CTX);
    expect(body).toContain("2026-10-10 05:41 → 2026-10-17 05:41 UTC (7 days)");
    expect(body).toContain(
      "99 `CI` runs (67 pull_request, 32 push); 30 cancelled or unfinished runs skipped",
    );
    expect(body).toContain("260 macOS/Windows test legs ran");
    expect(body).toContain("41 retried, and 33 were green only because of the retry");
    expect(body).toContain("3 such annotations were not counted");
    expect(body).toContain("at most 10 warning annotations per step");
    expect(body).toContain(
      "[workflow run](https://github.com/nimbus-agent/Nimbus/actions/runs/99)",
    );
    expect(body).toContain("312 GitHub API requests");
  });

  test("a local dry run says so instead of linking a run", () => {
    const body = renderIssueBody([], { ...CTX, runUrl: undefined });
    expect(body).toContain("a local dry run");
  });

  test("says plainly when nothing was flaky", () => {
    const body = renderIssueBody([], CTX);
    expect(body).toContain("No test failed on a first attempt and passed on its retry");
    expect(body).not.toContain("| # |");
  });
});

describe("renderCloseComment", () => {
  test("names the window, the scan and the run", () => {
    const c = renderCloseComment(CTX);
    expect(c).toContain("last 7 days");
    expect(c).toContain("99 runs, 260 legs");
    expect(c).toContain("https://github.com/nimbus-agent/Nimbus/actions/runs/99");
  });
});

// ── planIssueAction ────────────────────────────────────────────────────────────────────────────

describe("planIssueAction", () => {
  const exact = { number: 12, title: ISSUE_TITLE };
  const similar = { number: 5, title: `${ISSUE_TITLE} (old)` };

  test("flaky rows and no open issue → create", () => {
    expect(planIssueAction([similar], true)).toEqual({ kind: "create" });
  });

  test("flaky rows and an open issue with exactly that title → edit it", () => {
    expect(planIssueAction([similar, exact], true)).toEqual({ kind: "edit", number: 12 });
  });

  test("nothing flaky and an open issue → close it; nothing open → do nothing", () => {
    expect(planIssueAction([exact], false)).toEqual({ kind: "close", number: 12 });
    expect(planIssueAction([similar], false)).toEqual({ kind: "none" });
  });

  test("two open issues with the title → the oldest one is kept up to date", () => {
    expect(planIssueAction([exact, { number: 7, title: ISSUE_TITLE }], true)).toEqual({
      kind: "edit",
      number: 7,
    });
  });
});

// ── parseArgs ───────────────────────────────────────────────────────────────────────────────────

describe("parseArgs", () => {
  test("defaults to a 7-day dry run", () => {
    expect(parseArgs([])).toEqual({ days: 7, writeIssue: false });
  });

  test("reads --days in both spellings and --write-issue", () => {
    expect(parseArgs(["--days", "3"])).toEqual({ days: 3, writeIssue: false });
    expect(parseArgs(["--days=14", "--write-issue"])).toEqual({ days: 14, writeIssue: true });
  });

  test("rejects a bad window or an unknown flag with a message", () => {
    for (const argv of [
      ["--days", "0"],
      ["--days", "x"],
      ["--days", "31"],
      ["--days"],
      ["--nope"],
    ]) {
      expect(typeof parseArgs(argv)).toBe("string");
    }
  });
});

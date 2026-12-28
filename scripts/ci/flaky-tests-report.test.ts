import { describe, expect, test } from "bun:test";
import {
  LEGACY,
  MASKED,
  NOISE,
  type RawAnnotation,
  raw,
  runJson,
  STRUCTURED,
} from "./flaky-tests-report.test-helpers.ts";
import {
  type Annotation,
  flakyTestsForLeg,
  legLabel,
  parseAnnotations,
  parseCheckRuns,
  parseFlakyAnnotation,
  parseWorkflowRuns,
  selectRuns,
} from "./flaky-tests-report.ts";

function ann(...rows: RawAnnotation[]): Annotation[] {
  return parseAnnotations([rows]);
}
const NOT_HELPED = raw(
  "warning",
  "Retry did not help",
  "macos-15: attempt 1 failed 2 tests in 2 files; a full re-run failed too (exit 1).",
);
const TEST_FAILED = raw(
  "failure",
  "Test failed",
  "still broken > every time (AssertionError)",
  "packages/cli/src/x.test.ts",
  4,
);
const RUN_FAILED = raw(
  "failure",
  "Test run failed",
  "macos-15: exit 124 with no failing test named — a timeout, crash or hang; see the log above.",
);

// ── parseAnnotations ────────────────────────────────────────────────────────────────────────────

describe("parseAnnotations", () => {
  test("flattens --slurp pages and maps GitHub's fields", () => {
    const out = parseAnnotations([[STRUCTURED], [LEGACY]]);
    expect(out).toEqual([
      {
        path: "packages/gateway/test/integration/toolgen/toolgen-revoke.test.ts",
        line: 88,
        level: "warning",
        title: "Flaky test",
        message: "toolgen.revoke > a saved tool does NOT come back (TimeoutError)",
      },
      {
        path: ".github",
        line: 19021,
        level: "warning",
        title: "Flaky test",
        message: "(fail) install.ps1 installs from a served release [60001.66ms]",
      },
    ]);
  });

  test("a line of 0 means the command named no line; a null title is an empty one", () => {
    const [a] = parseAnnotations([
      [{ path: "a.ts", start_line: 0, annotation_level: "warning", title: null, message: "m" }],
    ]);
    expect(a?.line).toBeUndefined();
    expect(a?.title).toBe("");
  });

  test("skips entries that are not annotation objects", () => {
    expect(parseAnnotations([[null, 3, { path: "a" }], "x"])).toEqual([]);
    expect(parseAnnotations({ not: "pages" })).toEqual([]);
  });
});

// ── parseFlakyAnnotation ────────────────────────────────────────────────────────────────────────

describe("parseFlakyAnnotation", () => {
  test("reads a test-with-retry.ts annotation: file, line, name and failure type", () => {
    const [a] = ann(STRUCTURED);
    expect(a && parseFlakyAnnotation(a)).toEqual({
      format: "structured",
      file: "packages/gateway/test/integration/toolgen/toolgen-revoke.test.ts",
      line: 88,
      name: "toolgen.revoke > a saved tool does NOT come back",
      failureType: "TimeoutError",
    });
  });

  test("only the LAST parenthesised group is the type; the name keeps its own parentheses", () => {
    const [a] = ann(
      raw(
        "warning",
        "Flaky test",
        "startAuditShipper > a failing post (returns false) keeps the cursor (AssertionError)",
        "packages/gateway/src/audit/audit-shipper.test.ts",
        192,
      ),
    );
    const obs = a && parseFlakyAnnotation(a);
    expect(obs?.name).toBe("startAuditShipper > a failing post (returns false) keeps the cursor");
    expect(obs?.failureType).toBe("AssertionError");
  });

  test("reads a legacy annotation: drops `(fail) ` and the duration, and names no file", () => {
    const [a] = ann(LEGACY);
    expect(a && parseFlakyAnnotation(a)).toEqual({
      format: "legacy",
      file: undefined,
      line: undefined,
      name: "install.ps1 installs from a served release",
      failureType: undefined,
    });
  });

  test("a legacy name keeps its parentheses and dashes; only the trailing [ms] goes", () => {
    const [a] = ann(
      raw(
        "warning",
        "Flaky test",
        "(fail) startAuditShipper > a failing post (returns false) does NOT advance — rows retried [115.95ms]",
      ),
    );
    expect(a && parseFlakyAnnotation(a)?.name).toBe(
      "startAuditShipper > a failing post (returns false) does NOT advance — rows retried",
    );
  });

  test("a structured annotation that names no file reports none (GitHub's `.github` placeholder)", () => {
    const [a] = ann(raw("warning", "Flaky test", "loose > test (Error)", ".github", 7));
    const obs = a && parseFlakyAnnotation(a);
    expect(obs?.format).toBe("structured");
    expect(obs?.file).toBeUndefined();
  });

  test("normalises Windows separators and collapses a multi-line name", () => {
    const [a] = ann(
      raw("warning", "Flaky test", "100% done\nnext (TimeoutError)", "packages\\cli\\a.test.ts", 3),
    );
    const obs = a && parseFlakyAnnotation(a);
    expect(obs?.file).toBe("packages/cli/a.test.ts");
    expect(obs?.name).toBe("100% done next");
  });

  test("a structured message with no type suffix keeps the whole message as the name", () => {
    const [a] = ann(raw("warning", "Flaky test", "just a name", "a.test.ts", 1));
    const obs = a && parseFlakyAnnotation(a);
    expect(obs?.name).toBe("just a name");
    expect(obs?.failureType).toBeUndefined();
  });

  test("ignores every annotation that is not a flaky-test WARNING", () => {
    const others = ann(
      MASKED,
      NOT_HELPED,
      TEST_FAILED,
      RUN_FAILED,
      ...NOISE,
      raw("failure", "Flaky test", "a > b (Error)", "a.test.ts", 1),
      raw("warning", "Flaky test", "   ", "a.test.ts", 1),
    );
    expect(others.map(parseFlakyAnnotation).filter((o) => o !== undefined)).toEqual([]);
  });
});

// ── flakyTestsForLeg ────────────────────────────────────────────────────────────────────────────

describe("flakyTestsForLeg", () => {
  test("a retry that passed counts each flaky test it names", () => {
    const flaky2 = raw("warning", "Flaky test", "b > c (Error)", "packages/cli/b.test.ts", 9);
    const r = flakyTestsForLeg(ann(MASKED, STRUCTURED, flaky2, ...NOISE), "success");
    expect(r.retried).toBe(true);
    expect(r.masked).toBe(true);
    expect(r.unverified).toBe(0);
    expect(r.tests.map((t) => t.name)).toEqual([
      "toolgen.revoke > a saved tool does NOT come back",
      "b > c",
    ]);
  });

  test("legacy: a green leg counts its flaky tests even when the cap dropped the masked warning", () => {
    // The real shape of job 117125931902: four noise warnings, then the same `(fail)` line
    // twice (Bun prints it inline and again in its end-of-run recap) — and no
    // `Retry masked a failure`, because it would have been the step's eleventh warning.
    const dup = { ...LEGACY, start_line: 19026 };
    const r = flakyTestsForLeg(ann(...NOISE, LEGACY, dup), "success");
    expect(r.retried).toBe(true);
    expect(r.masked).toBe(true);
    expect(r.tests).toHaveLength(1);
  });

  test("legacy: a leg whose retry ALSO failed counts nothing — the old loop could not say which recovered", () => {
    const other = raw("warning", "Flaky test", "(fail) a > b [3.00ms]");
    const r = flakyTestsForLeg(ann(...NOISE, LEGACY, other, LEGACY), "failure");
    expect(r.retried).toBe(true);
    expect(r.masked).toBe(false);
    expect(r.tests).toEqual([]);
    expect(r.unverified).toBe(2);
  });

  test("structured: a retry that did not help still counts the tests it recovered", () => {
    const r = flakyTestsForLeg(ann(NOT_HELPED, STRUCTURED, TEST_FAILED), "failure");
    expect(r.masked).toBe(false);
    expect(r.tests.map((t) => t.name)).toEqual([
      "toolgen.revoke > a saved tool does NOT come back",
    ]);
  });

  test("structured: a retry that failed without naming anything is inconclusive and counts nothing", () => {
    // test-with-retry.ts labels every attempt-1 failure flaky when the retry left no JUnit
    // (killed by the cap, crashed) — the retry never said those tests passed.
    const r = flakyTestsForLeg(ann(NOT_HELPED, STRUCTURED, RUN_FAILED), "failure");
    expect(r.tests).toEqual([]);
    expect(r.unverified).toBe(1);
  });

  test("a leg with no retry annotations did not retry", () => {
    const r = flakyTestsForLeg(ann(...NOISE), "success");
    expect(r).toEqual({ retried: false, masked: false, tests: [], unverified: 0 });
  });

  test("a legacy retry that named no test still counts as a masked retry", () => {
    const r = flakyTestsForLeg(
      ann(raw("warning", "Attempt 1 failed with no (fail) line", "exit 124")),
      "success",
    );
    expect(r.retried).toBe(true);
    expect(r.masked).toBe(true);
    expect(r.tests).toEqual([]);
  });
});

// ── legLabel ────────────────────────────────────────────────────────────────────────────────────

describe("legLabel", () => {
  test("names the PR cross-platform legs by their matrix label", () => {
    expect(legLabel("PR quality — Cross-platform (windows-2025, 2/2)")).toBe("windows-2025, 2/2");
    expect(legLabel("PR quality — Cross-platform (macos-15)")).toBe("macos-15");
  });

  test("names the push Unit + Coverage legs on macOS and Windows", () => {
    expect(legLabel("CI — TS/Bun (macos-15) / Unit + Coverage — macos-15")).toBe("macos-15 (push)");
    expect(legLabel("CI — TS/Bun (windows-2025) / Unit + Coverage — windows-2025")).toBe(
      "windows-2025 (push)",
    );
    expect(legLabel("CI — TS/Bun (windows-2025) / Unit + Coverage — windows-2025, 1/2")).toBe(
      "windows-2025, 1/2 (push)",
    );
  });

  test("ignores every other check run, including the never-retrying Linux leg", () => {
    for (const name of [
      "CI — TS/Bun (ubuntu-24.04) / Unit + Coverage — ubuntu-24.04",
      "PR quality — TS/Bun (ubuntu-24.04) / Unit + Coverage — ubuntu-24.04",
      // The name a SKIPPED matrix job reports: GitHub never expands it.
      `PR quality — Cross-platform (\${{ matrix.label }})`,
      "CI — TS/Bun (windows-2025) / Unit + Coverage — windows-2025, 1/2, more",
      "CI — TS/Bun (windows-2025) / Coverage — Vault (windows-2025)",
      "E2E Desktop — macos-15",
      "PR quality — required gates",
    ]) {
      expect(legLabel(name)).toBeUndefined();
    }
  });
});

describe("parseWorkflowRuns + selectRuns", () => {
  const pages = [
    {
      total_count: 6,
      workflow_runs: [
        runJson(1, "pull_request", "success", "2026-10-16T10:00:00Z"),
        runJson(2, "push", "failure", "2026-10-15T10:00:00Z"),
        runJson(3, "pull_request", "cancelled", "2026-10-15T09:00:00Z"),
      ],
    },
    {
      total_count: 6,
      workflow_runs: [
        runJson(4, "pull_request", null, "2026-10-16T11:00:00Z", "in_progress"),
        runJson(5, "workflow_dispatch", "success", "2026-10-15T08:00:00Z"),
        runJson(6, "push", "success", "2026-10-01T08:00:00Z"),
        { id: "not-a-run" },
      ],
    },
  ];

  test("reads every page and drops malformed entries", () => {
    expect(parseWorkflowRuns(pages).map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("keeps finished push/pull_request runs in the window; counts what it skipped", () => {
    const { kept, skipped } = selectRuns(parseWorkflowRuns(pages), "2026-10-10T00:00:00Z");
    expect(kept.map((r) => r.id)).toEqual([1, 2]);
    // cancelled (3), unfinished (4), another event (5), older than the window (6)
    expect(skipped).toBe(4);
  });
});

describe("parseCheckRuns", () => {
  test("reads name, conclusion, URL and annotation count from every page", () => {
    const out = parseCheckRuns([
      {
        total_count: 2,
        check_runs: [
          {
            id: 11,
            name: "PR quality — Cross-platform (macos-15)",
            status: "completed",
            conclusion: "success",
            html_url: "https://github.com/o/r/actions/runs/1/job/11",
            output: { annotations_count: 3 },
          },
          { id: 12, name: "broken" },
        ],
      },
    ]);
    expect(out).toEqual([
      {
        id: 11,
        name: "PR quality — Cross-platform (macos-15)",
        conclusion: "success",
        url: "https://github.com/o/r/actions/runs/1/job/11",
        annotationsCount: 3,
      },
    ]);
  });
});

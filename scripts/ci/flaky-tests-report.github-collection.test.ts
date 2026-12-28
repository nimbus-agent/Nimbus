import { describe, expect, test } from "bun:test";
import { LEGACY, MASKED, NOISE, runJson, STRUCTURED } from "./flaky-tests-report.test-helpers.ts";
import {
  applyIssueAction,
  collectLegs,
  createGh,
  type Gh,
  ISSUE_LABEL,
  ISSUE_TITLE,
  main,
  type SpawnResult,
} from "./flaky-tests-report.ts";

// ── createGh ────────────────────────────────────────────────────────────────────────────────────

function fakeSpawn(results: SpawnResult[]) {
  const calls: { args: readonly string[]; stdin: string | undefined }[] = [];
  const spawn = async (args: readonly string[], stdin: string | undefined) => {
    calls.push({ args, stdin });
    const next = results.shift();
    if (next === undefined) throw new Error("unexpected gh call");
    return next;
  };
  return { spawn, calls };
}

const noSleep = async () => {};

describe("createGh", () => {
  test("pages() runs `gh api --paginate --slurp` and counts one request per page", async () => {
    const { spawn, calls } = fakeSpawn([{ code: 0, stdout: "[[1],[2]]", stderr: "" }]);
    const gh = createGh(spawn, noSleep);
    expect(await gh.pages("repos/o/r/x?per_page=100")).toEqual([[1], [2]]);
    expect(calls[0]?.args).toEqual(["api", "--paginate", "--slurp", "repos/o/r/x?per_page=100"]);
    expect(gh.calls()).toBe(2);
  });

  test("retries a server error once", async () => {
    const { spawn } = fakeSpawn([
      { code: 1, stdout: "", stderr: "gh: Server Error (HTTP 502)" },
      { code: 0, stdout: "[[]]", stderr: "" },
    ]);
    const gh = createGh(spawn, noSleep);
    expect(await gh.pages("p")).toEqual([[]]);
    expect(gh.calls()).toBe(2);
  });

  test("does not retry a client error, and the error says what failed", async () => {
    const { spawn, calls } = fakeSpawn([
      { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" },
    ]);
    const gh = createGh(spawn, noSleep);
    await expect(gh.pages("repos/o/r/missing")).rejects.toThrow(/repos\/o\/r\/missing.*HTTP 404/);
    expect(calls).toHaveLength(1);
  });

  test("rejects output that is not an array of pages", async () => {
    const { spawn } = fakeSpawn([{ code: 0, stdout: "not json", stderr: "" }]);
    await expect(createGh(spawn, noSleep).pages("p")).rejects.toThrow(/non-JSON/);
  });

  test("run() passes stdin through and counts one request", async () => {
    const { spawn, calls } = fakeSpawn([{ code: 0, stdout: "ok\n", stderr: "" }]);
    const gh = createGh(spawn, noSleep);
    expect(await gh.run(["issue", "edit", "1", "--body-file", "-"], "BODY")).toBe("ok\n");
    expect(calls[0]?.stdin).toBe("BODY");
    expect(gh.calls()).toBe(1);
  });
});

// ── collectLegs (a fake gh serving canned pages) ───────────────────────────────────────────────

function fakeGh(byPath: Record<string, unknown[]>): Gh & { requested: string[] } {
  const requested: string[] = [];
  let calls = 0;
  return {
    requested,
    pages: async (path) => {
      requested.push(path);
      const pages = byPath[path];
      if (pages === undefined) throw new Error(`no fixture for ${path}`);
      calls += pages.length;
      return pages;
    },
    run: async () => {
      calls += 1;
      return "";
    },
    calls: () => calls,
  };
}

function checkRun(id: number, name: string, conclusion: string | null, annotationsCount: number) {
  return {
    id,
    name,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    html_url: `https://github.com/o/r/actions/runs/1/job/${String(id)}`,
    output: { annotations_count: annotationsCount },
  };
}

describe("collectLegs", () => {
  const SINCE = "2026-10-10T00:00:00Z";
  const runsPath = `repos/o/r/actions/workflows/ci.yml/runs?created=${encodeURIComponent(`>=${SINCE}`)}&per_page=100&exclude_pull_requests=true`;
  const gh = fakeGh({
    [runsPath]: [
      {
        workflow_runs: [
          runJson(1, "pull_request", "success", "2026-10-16T10:00:00Z"),
          runJson(2, "push", "failure", "2026-10-15T10:00:00Z"),
          runJson(3, "pull_request", "cancelled", "2026-10-15T09:00:00Z"),
        ],
      },
    ],
    "repos/o/r/check-suites/10/check-runs?per_page=100&filter=all": [
      {
        check_runs: [
          checkRun(101, "PR quality — Cross-platform (windows-2025, 2/2)", "success", 6),
          checkRun(102, "PR quality — Cross-platform (macos-15)", "success", 0),
          checkRun(103, "PR quality — Cross-platform (windows-2025, 1/2)", "skipped", 0),
          checkRun(
            104,
            "PR quality — TS/Bun (ubuntu-24.04) / Unit + Coverage — ubuntu-24.04",
            "success",
            16,
          ),
        ],
      },
    ],
    "repos/o/r/check-suites/20/check-runs?per_page=100&filter=all": [
      {
        check_runs: [
          checkRun(
            201,
            "CI — TS/Bun (windows-2025) / Unit + Coverage — windows-2025",
            "failure",
            9,
          ),
          checkRun(202, "CI — TS/Bun (macos-15) / Unit + Coverage — macos-15", null, 0),
        ],
      },
    ],
    "repos/o/r/check-runs/101/annotations?per_page=100": [[MASKED, STRUCTURED, ...NOISE]],
    "repos/o/r/check-runs/201/annotations?per_page=100": [[...NOISE, LEGACY, LEGACY]],
  });

  test("lists runs, then legs, then reads annotations only where a retry could be", async () => {
    const out = await collectLegs(gh, "o/r", SINCE);
    expect(out.runs).toEqual({ pullRequest: 1, push: 1, skipped: 1 });
    // 101 and 102 and 201 ran; 103 was skipped and 202 has not finished.
    expect(out.legsRan).toBe(3);
    // 102 had no annotations, 104 is not a retrying leg: neither was read.
    expect(gh.requested.filter((p) => p.includes("/annotations"))).toEqual([
      "repos/o/r/check-runs/101/annotations?per_page=100",
      "repos/o/r/check-runs/201/annotations?per_page=100",
    ]);
    const byUrl = new Map(out.legs.map((l) => [l.url, l]));
    const pr = byUrl.get("https://github.com/o/r/actions/runs/1/job/101");
    expect(pr).toMatchObject({ leg: "windows-2025, 2/2", event: "pull_request", masked: true });
    expect(pr?.tests.map((t) => t.name)).toEqual([
      "toolgen.revoke > a saved tool does NOT come back",
    ]);
    const push = byUrl.get("https://github.com/o/r/actions/runs/1/job/201");
    expect(push).toMatchObject({
      leg: "windows-2025 (push)",
      event: "push",
      masked: false,
      unverified: 1,
    });
    expect(push?.runCreatedAt).toBe("2026-10-15T10:00:00Z");
    expect(gh.calls()).toBe(5);
  });
});

// ── applyIssueAction ───────────────────────────────────────────────────────────────────────────

function recordingGh(): Gh & { ran: { args: readonly string[]; stdin: string | undefined }[] } {
  const ran: { args: readonly string[]; stdin: string | undefined }[] = [];
  return {
    ran,
    pages: async () => [],
    run: async (args, stdin) => {
      ran.push({ args, stdin });
      return "https://github.com/o/r/issues/9\n";
    },
    calls: () => ran.length,
  };
}

describe("applyIssueAction", () => {
  test("create: makes sure the label exists, then opens the issue with the body on stdin", async () => {
    const gh = recordingGh();
    await applyIssueAction(gh, "o/r", { kind: "create" }, "BODY", "unused");
    expect(gh.ran[0]?.args.slice(0, 3)).toEqual(["label", "create", ISSUE_LABEL]);
    expect(gh.ran[0]?.args).toContain("--force");
    expect(gh.ran[1]?.args).toEqual([
      "issue",
      "create",
      "--repo",
      "o/r",
      "--title",
      ISSUE_TITLE,
      "--label",
      ISSUE_LABEL,
      "--body-file",
      "-",
    ]);
    expect(gh.ran[1]?.stdin).toBe("BODY");
  });

  test("edit: replaces the body of the open issue", async () => {
    const gh = recordingGh();
    await applyIssueAction(gh, "o/r", { kind: "edit", number: 12 }, "BODY", "unused");
    expect(gh.ran[1]?.args).toEqual([
      "issue",
      "edit",
      "12",
      "--repo",
      "o/r",
      "--add-label",
      ISSUE_LABEL,
      "--body-file",
      "-",
    ]);
    expect(gh.ran[1]?.stdin).toBe("BODY");
  });

  test("close: closes the issue with a comment and creates no label", async () => {
    const gh = recordingGh();
    await applyIssueAction(gh, "o/r", { kind: "close", number: 12 }, "unused", "GONE");
    expect(gh.ran).toEqual([
      { args: ["issue", "close", "12", "--repo", "o/r", "--comment", "GONE"], stdin: undefined },
    ]);
  });

  test("none: touches nothing", async () => {
    const gh = recordingGh();
    await applyIssueAction(gh, "o/r", { kind: "none" }, "unused", "unused");
    expect(gh.ran).toEqual([]);
  });
});

// ── main ───────────────────────────────────────────────────────────────────────────────────────

describe("main", () => {
  const NOW = new Date("2026-10-17T05:41:00Z");
  const SINCE = "2026-10-10T05:41:00Z";
  const runsPath = `repos/o/r/actions/workflows/ci.yml/runs?created=${encodeURIComponent(`>=${SINCE}`)}&per_page=100&exclude_pull_requests=true`;

  function harness(issues: { number: number; title: string }[]) {
    const out: string[] = [];
    const summaries: string[] = [];
    const ran: { args: readonly string[]; stdin: string | undefined }[] = [];
    const base = fakeGh({
      [runsPath]: [
        { workflow_runs: [runJson(1, "pull_request", "success", "2026-10-16T10:00:00Z")] },
      ],
      "repos/o/r/check-suites/10/check-runs?per_page=100&filter=all": [
        { check_runs: [checkRun(101, "PR quality — Cross-platform (macos-15)", "success", 2)] },
      ],
      "repos/o/r/check-runs/101/annotations?per_page=100": [[MASKED, STRUCTURED]],
    });
    const gh: Gh = {
      pages: base.pages,
      calls: base.calls,
      run: async (args, stdin) => {
        ran.push({ args, stdin });
        return args[1] === "list" ? JSON.stringify(issues) : "";
      },
    };
    const deps = {
      gh,
      env: {
        REPO: "o/r",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_REPOSITORY: "o/r",
        GITHUB_RUN_ID: "77",
      },
      now: NOW,
      print: (s: string) => out.push(s),
      appendSummary: async (s: string) => {
        summaries.push(s);
      },
    };
    return { deps, out, ran, summaries };
  }

  test("a dry run prints the body and writes nothing", async () => {
    const h = harness([]);
    expect(await main(["--days", "7"], h.deps)).toBe(0);
    const text = h.out.join("\n");
    expect(text).toContain("`toolgen.revoke > a saved tool does NOT come back`");
    expect(text).toContain("https://github.com/o/r/actions/runs/77");
    expect(text).toMatch(/3 GitHub API requests/);
    expect(h.ran).toEqual([]);
    expect(h.summaries).toHaveLength(1);
  });

  test("--write-issue edits the open issue in place", async () => {
    const h = harness([{ number: 4, title: ISSUE_TITLE }]);
    expect(await main(["--write-issue"], h.deps)).toBe(0);
    expect(h.ran.map((r) => r.args.slice(0, 2).join(" "))).toEqual([
      "issue list",
      "label create",
      "issue edit",
    ]);
    expect(h.ran[2]?.stdin).toContain("toolgen.revoke");
  });

  test("a usage error exits 2 without calling GitHub", async () => {
    const h = harness([]);
    expect(await main(["--days", "0"], h.deps)).toBe(2);
    expect(h.deps.gh.calls()).toBe(0);
  });

  test("an API failure exits 1 and never touches the issue", async () => {
    const h = harness([]);
    const failing: Gh = { ...h.deps.gh, pages: async () => Promise.reject(new Error("HTTP 502")) };
    expect(await main(["--write-issue"], { ...h.deps, gh: failing })).toBe(1);
    expect(h.ran).toEqual([]);
    expect(h.out.join("\n")).toContain("::error");
  });
});

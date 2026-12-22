import { describe, expect, test } from "bun:test";
import { renderFleetDigest } from "./fleet-digest.ts";
import { baseJob } from "./testing/fleet-digest.test-helpers.ts";

describe("renderFleetDigest", () => {
  const empty = {
    firstObservation: [],
    notSummarizable: [],
    noBriefInWindow: [],
    agentChanged: [],
  };

  test("the preamble states the window AND that predecessors may predate it", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 86_400_000,
      generatedAt: 0,
      jobs: [],
      notCompared: empty,
    });
    expect(md).toContain("24h");
    expect(md).toMatch(/may be older than/i);
  });

  test("every Not compared subsection is present even when empty", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      jobs: [],
      notCompared: empty,
    });
    expect(md).toContain("## Not compared");
    expect(md).toContain("First observation: 0");
    expect(md).toContain("Not summarizable: 0");
    expect(md).toContain("No brief in window: 0");
    expect(md).toContain("Agent changed: 0");
  });

  test("the default window renders as 24h, not 1.0d", () => {
    // The 24h boundary sits on the HOURS side: the default window is exactly 86_400_000 and
    // "the last 1.0d" is a worse way to say "the last 24h".
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 86_400_000,
      generatedAt: 0,
      jobs: [],
      notCompared: empty,
    });
    expect(md).toContain("24h");
    expect(md).not.toContain("1.0d");
  });

  test("a week-long comparison span renders as 7d", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 86_400_000,
      generatedAt: 0,
      notCompared: empty,
      jobs: [
        {
          jobId: "weekly",
          agentMethod: "agents.ghost",
          configured: true,
          status: "unchanged",
          minDelta: 1,
          currentBriefId: "c",
          currentCreatedAt: 0,
          predecessorBriefId: "p",
          predecessorCreatedAt: 0,
          comparisonSpanMs: 7 * 86_400_000,
          metrics: {},
          metricsSuppressed: 0,
          keysAppeared: [],
          keysResolved: [],
        },
      ],
    });
    expect(md).toContain("7d");
  });

  test("an unchanged job gets a line, never silent omission", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      notCompared: empty,
      jobs: [
        {
          jobId: "j1",
          agentMethod: "agents.ghost",
          configured: true,
          status: "unchanged",
          minDelta: 1,
          currentBriefId: "c",
          currentCreatedAt: 0,
          predecessorBriefId: "p",
          predecessorCreatedAt: 0,
          comparisonSpanMs: 0,
          metrics: {},
          metricsSuppressed: 0,
          keysAppeared: [],
          keysResolved: [],
        },
      ],
    });
    expect(md).toContain("j1");
    expect(md).toMatch(/unchanged/i);
  });

  test("an unconfigured job is marked", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      notCompared: empty,
      jobs: [
        {
          jobId: "retired",
          agentMethod: "agents.ghost",
          configured: false,
          status: "unchanged",
          minDelta: 1,
          currentBriefId: "c",
          currentCreatedAt: 0,
          predecessorBriefId: "p",
          predecessorCreatedAt: 0,
          comparisonSpanMs: 0,
          metrics: {},
          metricsSuppressed: 0,
          keysAppeared: [],
          keysResolved: [],
        },
      ],
    });
    expect(md).toContain("[unconfigured]");
  });

  test("a suppressed change names the threshold", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      notCompared: empty,
      jobs: [
        {
          jobId: "j1",
          agentMethod: "agents.ghost",
          configured: true,
          status: "unchanged_within_threshold",
          minDelta: 5,
          currentBriefId: "c",
          currentCreatedAt: 0,
          predecessorBriefId: "p",
          predecessorCreatedAt: 0,
          comparisonSpanMs: 0,
          metrics: {},
          metricsSuppressed: 1,
          keysAppeared: [],
          keysResolved: [],
        },
      ],
    });
    expect(md).toContain("5");
    expect(md).toMatch(/threshold/i);
  });

  // I4 red-prove: a job that changed AND had a metric withheld below the threshold must disclose
  // the withholding, naming the threshold — today nothing prints when `status` is "changed".
  test("a withheld metric is disclosed even on a job reported as changed", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      notCompared: empty,
      jobs: [
        {
          jobId: "j1",
          agentMethod: "agents.ghost",
          configured: true,
          status: "changed",
          minDelta: 5,
          currentBriefId: "c",
          currentCreatedAt: 0,
          predecessorBriefId: "p",
          predecessorCreatedAt: 0,
          comparisonSpanMs: 0,
          metrics: { big: { before: 10, after: 20, delta: 10 } },
          metricsSuppressed: 1,
          keysAppeared: [],
          keysResolved: [],
        },
      ],
    });
    expect(md).toMatch(/1 metric withheld below digest_min_delta = 5/);
  });

  // --- Finding 1: untrusted strings must not be able to break table/structure. ---

  test("a metric name containing a pipe keeps the table at four columns", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      notCompared: empty,
      jobs: [baseJob({ metrics: { "weird|name": { before: 1, after: 2, delta: 1 } } })],
    });
    const row = md.split("\n").find((l) => l.includes("weird"));
    expect(row).toBeDefined();
    // Split on an UNESCAPED pipe only — an escaped `\|` must not count as a column delimiter.
    // "| metric | before | after | delta |" splits into 6 pieces: leading "", 4 cells, trailing "".
    const cols = (row ?? "").split(/(?<!\\)\|/);
    expect(cols).toHaveLength(6);
  });

  test("a BACKSLASH before a pipe does not smuggle a live delimiter through the escape", () => {
    // CodeQL: "incomplete string escaping". Escaping the pipe alone turns `a\|b` into `a\\|b`,
    // where Markdown reads `\\` as one literal backslash and the pipe after it is LIVE — so the
    // row breaks anyway. The escape character has to be escaped first.
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      notCompared: empty,
      jobs: [baseJob({ metrics: { "a\\|b": { before: 1, after: 2, delta: 1 } } })],
    });
    const row = md.split("\n").find((l) => l.includes("a\\")) ?? "";
    expect(row).not.toBe("");
    // Assert the EXACT escaped form, not a column count. The `(?<!\\)\|` split used by the test
    // above cannot tell these two apart — it reports six columns for the broken output and the
    // fixed one alike, because it does not model Markdown's backslash pairing. Checked: a test
    // written that way passes before the fix as well as after, which makes it no test at all.
    //
    // One backslash in the input must become two (a literal backslash), and the pipe must gain its
    // own — three in total, then the pipe. The pre-fix output had exactly two.
    const bs = "\\";
    expect(row).toContain(`a${bs}${bs}${bs}|b`);
    const backslashes = (row.match(/\\/g) ?? []).length;
    expect(backslashes).toBe(3);
  });

  test("a finding key containing a newline plus a forged heading does not produce a second heading", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      notCompared: empty,
      jobs: [baseJob({ keysAppeared: ["p1:open_pr:github:Fix\n## Forged heading"] })],
    });
    // A newline in a finding key must not let it escape its bullet and become its own heading line.
    expect(md).not.toMatch(/^## Forged heading$/m);
  });
});

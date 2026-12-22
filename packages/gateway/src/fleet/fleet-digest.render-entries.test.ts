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

  // --- Finding 2: assert the actual rendered text of the populated paths, not just no-throw. ---

  test("a two-sided metric renders a plain delta row", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      notCompared: empty,
      jobs: [baseJob({ metrics: { open_prs: { before: 10, after: 15, delta: 5 } } })],
    });
    expect(md).toContain("| open_prs | 10 | 15 | 5 |");
  });

  test("a one-sided metric shows (new metric) / (no longer reported) with an em dash, never 0 or null", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      notCompared: empty,
      jobs: [
        baseJob({
          metrics: {
            newer: { before: null, after: 7, delta: null },
            gone: { before: 7, after: null, delta: null },
          },
        }),
      ],
    });
    expect(md).toContain("| newer (new metric) | — | 7 | — |");
    expect(md).toContain("| gone (no longer reported) | 7 | — | — |");
    expect(md).not.toContain("| 0 |");
    expect(md).not.toContain("null");
  });

  test("a populated Appeared and Resolved list renders the count and every entry", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      notCompared: empty,
      jobs: [baseJob({ keysAppeared: ["p2"], keysResolved: ["p1"] })],
    });
    expect(md).toContain("Appeared (1):");
    expect(md).toContain("- p2");
    expect(md).toContain("Resolved (1):");
    expect(md).toContain("- p1");
  });

  test("a populated firstObservation entry renders its bullet text", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      jobs: [],
      notCompared: {
        ...empty,
        firstObservation: [{ jobId: "new-job", briefId: "b1", createdAt: 0, configured: true }],
      },
    });
    expect(md).toContain("First observation: 1");
    expect(md).toContain("- new-job — one brief so far, nothing to compare");
  });

  test("an unconfigured firstObservation entry is marked", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      jobs: [],
      notCompared: {
        ...empty,
        firstObservation: [{ jobId: "retired", briefId: "b1", createdAt: 0, configured: false }],
      },
    });
    expect(md).toContain("- retired [unconfigured] — one brief so far, nothing to compare");
  });

  test("a populated notSummarizable entry renders its role and reason", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      jobs: [],
      notCompared: {
        ...empty,
        notSummarizable: [
          {
            jobId: "j2",
            briefId: "b2",
            role: "current",
            reason: "unreadable agents.ghost brief",
            configured: true,
          },
        ],
      },
    });
    expect(md).toContain("Not summarizable: 1");
    expect(md).toContain("- j2 (current) — unreadable agents.ghost brief");
  });

  test("an unconfigured notSummarizable entry is marked", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      jobs: [],
      notCompared: {
        ...empty,
        notSummarizable: [
          {
            jobId: "retired",
            briefId: "b2",
            role: "current",
            reason: "unreadable agents.ghost brief",
            configured: false,
          },
        ],
      },
    });
    expect(md).toContain("- retired [unconfigured] (current) — unreadable agents.ghost brief");
  });

  test("a populated noBriefInWindow entry renders its configured agent", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      jobs: [],
      notCompared: {
        ...empty,
        noBriefInWindow: [{ jobId: "j3", agent: "ghost", configured: true }],
      },
    });
    expect(md).toContain("No brief in window: 1");
    expect(md).toContain("- j3 (ghost) — configured, produced nothing");
  });

  test("a populated agentChanged entry renders the from/to agent methods", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      jobs: [],
      notCompared: {
        ...empty,
        agentChanged: [
          { jobId: "j4", from: "agents.catchup", to: "agents.ghost", configured: true },
        ],
      },
    });
    expect(md).toContain("Agent changed: 1");
    expect(md).toContain("- j4 — agents.catchup → agents.ghost, not comparable");
  });

  test("an unconfigured agentChanged entry is marked", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 1000,
      generatedAt: 0,
      jobs: [],
      notCompared: {
        ...empty,
        agentChanged: [
          { jobId: "retired", from: "agents.catchup", to: "agents.ghost", configured: false },
        ],
      },
    });
    expect(md).toContain(
      "- retired [unconfigured] — agents.catchup → agents.ghost, not comparable",
    );
  });

  // Task 7 fix round 1: the spec requires a config-named-only digest's rendered Markdown to stay
  // byte-identical to before this PR, and every OTHER assertion in this file is toContain/toMatch,
  // so none of them would notice a stray character added anywhere in the document. This is the
  // real byte-identity guard. EXPECTED was captured by running this exact scenario (one compared
  // job with a metric table and key churn, plus one entry in each of the four `notCompared`
  // populations) through the PRE-SWEEP renderer — `git show 1d070093:packages/gateway/src/fleet/
  // fleet-digest.ts`, Task 6's commit, the last one before this slice touched this file — never
  // through the current code. A `sweeps: []` field is added to the input below only because the
  // current `renderFleetDigest`'s parameter type requires it; the pre-sweep renderer never saw it
  // and produced this exact string without it.
  test("(byte-identity) a config-named-only digest renders EXACTLY the pre-sweep output", () => {
    const md = renderFleetDigest({
      sweeps: [],
      windowMs: 86_400_000,
      generatedAt: 0,
      jobs: [
        {
          jobId: "svc-a",
          agentMethod: "agents.ghost",
          configured: true,
          status: "changed",
          minDelta: 1,
          currentBriefId: "c1",
          currentCreatedAt: 5000,
          predecessorBriefId: "p1",
          predecessorCreatedAt: 100,
          comparisonSpanMs: 4900,
          metrics: { ghost_peers: { before: 2, after: 3, delta: 1 } },
          metricsSuppressed: 0,
          keysAppeared: ["p2"],
          keysResolved: ["p1"],
        },
      ],
      notCompared: {
        firstObservation: [{ jobId: "new-job", briefId: "b1", createdAt: 0, configured: true }],
        notSummarizable: [
          {
            jobId: "j2",
            briefId: "b2",
            role: "current",
            reason: "unreadable agents.ghost brief",
            configured: true,
          },
        ],
        noBriefInWindow: [{ jobId: "j3", agent: "ghost", configured: true }],
        agentChanged: [
          { jobId: "j4", from: "agents.catchup", to: "agents.ghost", configured: true },
        ],
      },
    });
    // EXPECTED is the literal byte-for-byte capture from the pre-sweep renderer (see comment
    // above) — never re-derived from the current renderer.
    const EXPECTED =
      "# Fleet digest\n" +
      "\n" +
      "Window: the last 24h. Each job is compared against its own previous brief, which may be older than the window above; the comparison span is given per job.\n" +
      "\n" +
      "## svc-a\n" +
      "\n" +
      "agents.ghost · compared over 0m · changed\n" +
      "\n" +
      "| metric | before | after | delta |\n" +
      "| --- | --- | --- | --- |\n" +
      "| ghost_peers | 2 | 3 | 1 |\n" +
      "\n" +
      "Appeared (1):\n" +
      "- p2\n" +
      "\n" +
      "Resolved (1):\n" +
      "- p1\n" +
      "\n" +
      "## Not compared\n" +
      "\n" +
      "First observation: 1\n" +
      "- new-job — one brief so far, nothing to compare\n" +
      "Not summarizable: 1\n" +
      "- j2 (current) — unreadable agents.ghost brief\n" +
      "No brief in window: 1\n" +
      "- j3 (ghost) — configured, produced nothing\n" +
      "Agent changed: 1\n" +
      "- j4 — agents.catchup → agents.ghost, not comparable\n";
    expect(md).toBe(EXPECTED);
  });
});

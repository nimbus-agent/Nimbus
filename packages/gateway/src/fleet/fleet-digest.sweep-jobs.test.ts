import { describe, expect, test } from "bun:test";
import type { NimbusFleetJobToml } from "../config/fleet-toml.ts";
import { buildFleetDigest } from "./fleet-digest.ts";
import { setupFleetJobUnion } from "./testing/fleet-digest.test-helpers.ts";

describe("buildFleetDigest assembles the job union", () => {
  const suite = setupFleetJobUnion();
  const { ghostBase, ghostFindings, catchupFindings, insertBrief } = suite;

  function job(name: string, agent: string, digestMinDelta = 1): NimbusFleetJobToml {
    return { name, agent, intervalSeconds: 3600, params: {}, digestMinDelta, sweep: null };
  }

  describe("sweep jobs", () => {
    const SWEEP_JOB: NimbusFleetJobToml = {
      name: "sym",
      agent: "ghost",
      intervalSeconds: 86_400,
      params: {},
      digestMinDelta: 1,
      sweep: { kind: "symbols", maxSubjects: 2, pathPrefix: null },
    };
    const brief = (subjectKey: string, createdAt: number, peers: string[]): void =>
      insertBrief({
        jobId: "sym",
        subjectKey,
        agentMethod: "agents.ghost",
        createdAt,
        findings: ghostFindings(peers),
      });

    test("groups a sweep job into ONE sweeps entry with per-subject outcomes", () => {
      brief("symbols:a", 100, ["p1"]);
      brief("symbols:a", 5000, ["p1", "p2"]); // moved
      brief("symbols:b", 100, ["p1"]);
      brief("symbols:b", 5000, ["p1"]); // unchanged
      for (const k of ["c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n"]) {
        brief(`symbols:${k}`, 5000, ["p1"]); // first observation
      }
      suite.store.recordSweepEnumeration("sym", {
        kind: "symbols",
        subjectsTotal: 40,
        emptyReason: null,
      });

      const r = buildFleetDigest({
        store: suite.store,
        jobs: [SWEEP_JOB],
        windowMs: 1000,
        now: 5500,
        retentionDays: 14,
      });
      expect(r.jobs).toEqual([]);
      expect(r.notCompared.firstObservation).toEqual([]);
      expect(r.sweeps).toHaveLength(1);
      const s = r.sweeps[0];
      expect(s?.moved.map((m) => m.subjectKey)).toEqual(["symbols:a"]);
      expect(s?.unchangedCount).toBe(1);
      expect(s?.firstObservationKeys).toHaveLength(12);
      expect(s?.subjectsSweptInWindow).toBe(14);
      expect(s?.rotationRunsEstimate).toBe(20);
      expect(s?.rotationMsEstimate).toBe(20 * 86_400_000);
      expect(s?.rotationExceedsRetention).toBe(true);
      expect(s?.noBriefInWindow).toBe(false);

      expect(r.markdown).toContain("## sym (sweep: symbols)");
      expect(r.markdown).toContain("swept 14 of 40 subjects this window");
      expect(r.markdown).toContain("cannot report movement");
      expect(r.markdown).toContain("First observation: 12");
      expect(r.markdown).toContain("- … and 2 more");
      expect(r.markdown).toContain("### symbols:a");
    });

    test("a configured sweep with no brief in the window reports noBriefInWindow at JOB level", () => {
      const r = buildFleetDigest({
        store: suite.store,
        jobs: [SWEEP_JOB],
        windowMs: 1000,
        now: 5500,
        retentionDays: 14,
      });
      expect(r.sweeps[0]?.noBriefInWindow).toBe(true);
      expect(r.notCompared.noBriefInWindow).toEqual([]);
      expect(r.markdown).toContain("No brief in window: yes");
      // `coverageLine`'s unknown branch: no `recordSweepEnumeration` call in this test means
      // `subjectsTotal` is null, which must read as an unknown total rather than a silent 0.
      expect(r.markdown).toContain("an unknown number of");
      expect(r.markdown).toContain("full rotation unknown");
    });

    test("an UNCONFIGURED job whose briefs carry non-job subject keys is still grouped as a sweep", () => {
      insertBrief({
        jobId: "gone",
        subjectKey: "services:checkout",
        agentMethod: "agents.ghost",
        createdAt: 5000,
        findings: ghostFindings(["p1"]),
      });
      const r = buildFleetDigest({
        store: suite.store,
        jobs: [],
        windowMs: 1000,
        now: 5500,
        retentionDays: 14,
      });
      expect(r.sweeps[0]).toMatchObject({
        jobId: "gone",
        sweepKind: "services",
        configured: false,
        rotationRunsEstimate: null,
      });
      expect(r.markdown).toContain("[unconfigured]");
    });

    // Whole-branch review finding 6: a job DEMOTED to config-named mid-window (its `sweep` key
    // just removed) still has sweep-keyed briefs sitting in the window from before the edit. The
    // old filter short-circuited on `cfg !== undefined` before ever checking the briefs, so this
    // job read as config-named, `briefPairForSubject({ subjectKey: jobId })` found nothing (the
    // real brief is keyed `services:checkout`, not `gone`), and it landed in
    // `notCompared.noBriefInWindow` — "configured, produced nothing" — a false negative, not an
    // absence of data. The promote direction (test above) was already handled; this is its mirror.
    test("a job DEMOTED to config-named mid-window is still grouped as a sweep", () => {
      insertBrief({
        jobId: "gone",
        subjectKey: "services:checkout",
        agentMethod: "agents.ghost",
        createdAt: 5000,
        findings: ghostFindings(["p1"]),
      });
      const r = buildFleetDigest({
        store: suite.store,
        jobs: [job("gone", "ghost")], // configured, but WITHOUT `sweep` any more
        windowMs: 1000,
        now: 5500,
        retentionDays: 14,
      });
      expect(r.sweeps[0]).toMatchObject({
        jobId: "gone",
        sweepKind: "services",
        configured: true,
      });
      expect(r.notCompared.noBriefInWindow).toEqual([]);
      expect(r.jobs).toEqual([]);
    });

    // Controller ruling: the brief's version of this test asserted
    // `r.markdown` against `renderFleetDigest({ ...same data... })`, which compares the renderer's
    // output against itself and cannot fail independently. Omitted; the two assertions below
    // (an empty sweeps array, and no "(sweep:" text) are what this test actually checks, and the
    // pre-existing golden Markdown tests in `describe("renderFleetDigest", ...)` remain the real
    // byte-identity guard, exercised again by Step 7's red-prove.
    test("(red-prove) a fleet with no sweeps has an empty sweeps array and no sweep section", () => {
      insertBrief({
        jobId: "j1",
        agentMethod: "agents.ghost",
        createdAt: 100,
        findings: ghostFindings(["p1"]),
      });
      insertBrief({
        jobId: "j1",
        agentMethod: "agents.ghost",
        createdAt: 5000,
        findings: ghostFindings(["p2"]),
      });
      const r = buildFleetDigest({
        store: suite.store,
        jobs: [job("j1", "ghost")],
        windowMs: 1000,
        now: 5500,
        retentionDays: 14,
      });
      expect(r.sweeps).toEqual([]);
      expect(r.markdown).not.toContain("(sweep:");
    });

    test("the same database renders the same bytes twice, keys code-unit sorted", () => {
      brief("symbols:b", 5000, ["p1"]);
      brief("symbols:a", 5000, ["p1"]);
      const once = buildFleetDigest({
        store: suite.store,
        jobs: [SWEEP_JOB],
        windowMs: 1000,
        now: 5500,
        retentionDays: 14,
      });
      const twice = buildFleetDigest({
        store: suite.store,
        jobs: [SWEEP_JOB],
        windowMs: 1000,
        now: 5500,
        retentionDays: 14,
      });
      expect(once.markdown).toBe(twice.markdown);
      expect(once.sweeps[0]?.firstObservationKeys).toEqual(["symbols:a", "symbols:b"]);
    });

    // Fix round 2: the five tests above only ever produce `moved`, plain `unchangedCount` and
    // `firstObservationKeys` — none exercises `unchangedWithinThresholdCount`, `notSummarizable`
    // or `agentChanged` on `buildSweepDigest`'s per-subject classification. These three mirror the
    // job-level equivalents already in this file (the `compareSummaries`
    // "unchanged_within_threshold" cases above, "a job repointed at a different agent is NOT
    // diffed across shapes", and "both sides unreadable produce TWO notSummarizable entries, one
    // per role").
    const ghostFindingsWithRanks = (entries: readonly { peerId: string; rank: string }[]): string =>
      JSON.stringify({
        ...ghostBase,
        kind: "ghost",
        query: { file: "a.ts" },
        startEntityId: null,
        findings: entries.map((e) => ({
          peerId: e.peerId,
          expert: null,
          rank: e.rank,
          context: [],
          suggestedContact: "",
        })),
      });

    test("a subject pair whose metric moves below the job's digest_min_delta is unchangedWithinThreshold, not unchanged", () => {
      const thresholdJob: NimbusFleetJobToml = { ...SWEEP_JOB, digestMinDelta: 2 };
      insertBrief({
        jobId: "sym",
        subjectKey: "symbols:x",
        agentMethod: "agents.ghost",
        createdAt: 100,
        findings: ghostFindingsWithRanks([
          { peerId: "p1", rank: "medium" },
          { peerId: "p2", rank: "medium" },
        ]),
      });
      insertBrief({
        jobId: "sym",
        subjectKey: "symbols:x",
        agentMethod: "agents.ghost",
        createdAt: 5000,
        // Same peer set (no key churn); one peer's rank moves medium -> high, so rank_medium and
        // rank_high each shift by magnitude 1 — below this job's digest_min_delta of 2, so BOTH
        // are suppressed and the pair must read as unchanged-within-threshold, never plain
        // unchanged (spec's `unchangedCount` / `unchangedWithinThresholdCount` separation).
        findings: ghostFindingsWithRanks([
          { peerId: "p1", rank: "high" },
          { peerId: "p2", rank: "medium" },
        ]),
      });
      const r = buildFleetDigest({
        store: suite.store,
        jobs: [thresholdJob],
        windowMs: 1000,
        now: 5500,
        retentionDays: 14,
      });
      const s = r.sweeps[0];
      expect(s?.unchangedWithinThresholdCount).toBe(1);
      expect(s?.unchangedCount).toBe(0);
      expect(r.markdown).toContain("Unchanged within digest_min_delta: 1");
    });

    test("a subject pair whose two briefs carry different agent methods is agentChanged, not diffed", () => {
      insertBrief({
        jobId: "sym",
        subjectKey: "symbols:y",
        agentMethod: "agents.catchup",
        createdAt: 100,
        findings: catchupFindings(),
      });
      insertBrief({
        jobId: "sym",
        subjectKey: "symbols:y",
        agentMethod: "agents.ghost",
        createdAt: 5000,
        findings: ghostFindings(["p1"]),
      });
      const r = buildFleetDigest({
        store: suite.store,
        jobs: [SWEEP_JOB],
        windowMs: 1000,
        now: 5500,
        retentionDays: 14,
      });
      const s = r.sweeps[0];
      expect(s?.agentChanged).toEqual([
        {
          subjectKey: "symbols:y",
          briefId: expect.any(String),
          reason: "agents.catchup → agents.ghost, not comparable",
        },
      ]);
      // NOT in notSummarizable: both briefs read fine, the comparison is what failed (mirrors
      // the job-level "NOT diffed across shapes" test).
      expect(s?.notSummarizable).toEqual([]);
      expect(r.markdown).toContain("Agent changed: 1");
      expect(r.markdown).toContain("- symbols:y — agents.catchup → agents.ghost, not comparable");
    });

    test("a subject pair with unreadable findings JSON produces TWO notSummarizable entries, one per role", () => {
      insertBrief({
        jobId: "sym",
        subjectKey: "symbols:z",
        agentMethod: "agents.ghost",
        createdAt: 100,
        findingsJson: "{{{",
      });
      insertBrief({
        jobId: "sym",
        subjectKey: "symbols:z",
        agentMethod: "agents.ghost",
        createdAt: 5000,
        findingsJson: "}}}",
      });
      const r = buildFleetDigest({
        store: suite.store,
        jobs: [SWEEP_JOB],
        windowMs: 1000,
        now: 5500,
        retentionDays: 14,
      });
      const s = r.sweeps[0];
      expect(s?.notSummarizable).toHaveLength(2);
      expect(s?.notSummarizable).toContainEqual(
        expect.objectContaining({
          subjectKey: "symbols:z",
          reason: expect.stringContaining("(current)"),
        }),
      );
      expect(s?.notSummarizable).toContainEqual(
        expect.objectContaining({
          subjectKey: "symbols:z",
          reason: expect.stringContaining("(predecessor)"),
        }),
      );
      expect(r.markdown).toContain("Not summarizable: 2");
      expect(r.markdown).toContain("- symbols:z — unreadable agents.ghost brief (current)");
      expect(r.markdown).toContain("- symbols:z — unreadable agents.ghost brief (predecessor)");
    });
  });
});

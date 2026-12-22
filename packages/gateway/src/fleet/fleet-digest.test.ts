import { describe, expect, test } from "bun:test";
import type { NimbusFleetJobToml } from "../config/fleet-toml.ts";
import { buildFleetDigest } from "./fleet-digest.ts";
import { setupFleetJobUnion } from "./testing/fleet-digest.test-helpers.ts";

describe("buildFleetDigest assembles the job union", () => {
  const suite = setupFleetJobUnion();
  const { ghostFindings, catchupFindings, insertBrief } = suite;

  function job(name: string, agent: string, digestMinDelta = 1): NimbusFleetJobToml {
    return { name, agent, intervalSeconds: 3600, params: {}, digestMinDelta, sweep: null };
  }

  test("a configured job with no brief in window lands in noBriefInWindow", () => {
    const r = buildFleetDigest({
      store: suite.store,
      jobs: [job("j1", "ghost")],
      windowMs: 1000,
      now: 5000,
      retentionDays: 14,
    });
    expect(r.notCompared.noBriefInWindow).toEqual([
      { jobId: "j1", agent: "ghost", configured: true },
    ]);
    expect(r.jobs).toEqual([]);
  });

  // I1 red-prove: a future-dated brief (NTP correction) must not put an unconfigured job into
  // `noBriefInWindow` at all — `jobIdsWithBriefsInWindow` and `briefPairForSubject` must agree on
  // the upper bound, or the union admits the job while the pair query then finds no `current` for it.
  test("a future-dated brief for an unconfigured job does not appear in noBriefInWindow", () => {
    insertBrief({
      jobId: "retired-ghost",
      agentMethod: "agents.ghost",
      createdAt: 99_000,
      findings: ghostFindings(["p1"]),
    });
    const r = buildFleetDigest({
      store: suite.store,
      jobs: [],
      windowMs: 1000,
      now: 5000,
      retentionDays: 14,
    });
    expect(r.notCompared.noBriefInWindow).toEqual([]);
    expect(r.jobs).toEqual([]);
    expect(r.notCompared.firstObservation).toEqual([]);
  });

  // I3 red-prove: the `[unconfigured]` marker must survive into every `notCompared` population,
  // not only `FleetJobDigest`. firstObservation and agentChanged are each reachable for a job that
  // was removed from config but still has real in-window briefs.
  test("firstObservation carries configured:false for a retired job", () => {
    insertBrief({
      jobId: "retired",
      agentMethod: "agents.ghost",
      createdAt: 4500,
      findings: ghostFindings(["p1"]),
    });
    const r = buildFleetDigest({
      store: suite.store,
      jobs: [],
      windowMs: 1000,
      now: 5000,
      retentionDays: 14,
    });
    expect(r.notCompared.firstObservation).toEqual([
      { jobId: "retired", briefId: expect.any(String), createdAt: 4500, configured: false },
    ]);
  });

  test("agentChanged carries configured:false for a retired job", () => {
    insertBrief({
      jobId: "retired",
      agentMethod: "agents.catchup",
      createdAt: 4000,
      findings: catchupFindings(),
    });
    insertBrief({
      jobId: "retired",
      agentMethod: "agents.ghost",
      createdAt: 4500,
      findings: ghostFindings(["p1"]),
    });
    const r = buildFleetDigest({
      store: suite.store,
      jobs: [],
      windowMs: 1000,
      now: 5000,
      retentionDays: 14,
    });
    expect(r.notCompared.agentChanged).toEqual([
      { jobId: "retired", from: "agents.catchup", to: "agents.ghost", configured: false },
    ]);
  });

  test("a job with briefs but no config is reported with configured:false", () => {
    insertBrief({
      jobId: "retired",
      agentMethod: "agents.ghost",
      createdAt: 4000,
      findings: ghostFindings(["p1"]),
    });
    insertBrief({
      jobId: "retired",
      agentMethod: "agents.ghost",
      createdAt: 4500,
      findings: ghostFindings(["p1", "p2"]),
    });
    const r = buildFleetDigest({
      store: suite.store,
      jobs: [],
      windowMs: 1000,
      now: 5000,
      retentionDays: 14,
    });
    expect(r.jobs).toHaveLength(1);
    expect(r.jobs[0]?.configured).toBe(false);
    expect(r.jobs[0]?.keysAppeared).toEqual(["p2"]);
  });

  test("a single brief lands in firstObservation, not as all-new", () => {
    insertBrief({
      jobId: "j1",
      agentMethod: "agents.ghost",
      createdAt: 4500,
      findings: ghostFindings(["p1"]),
    });
    const r = buildFleetDigest({
      store: suite.store,
      jobs: [job("j1", "ghost")],
      windowMs: 1000,
      now: 5000,
      retentionDays: 14,
    });
    expect(r.jobs).toEqual([]);
    expect(r.notCompared.firstObservation[0]?.jobId).toBe("j1");
  });

  test("an unreadable brief is disclosed with its ROLE, not dropped", () => {
    insertBrief({ jobId: "j1", agentMethod: "agents.ghost", createdAt: 4000, findingsJson: "{{{" });
    insertBrief({
      jobId: "j1",
      agentMethod: "agents.ghost",
      createdAt: 4500,
      findings: ghostFindings(["p1"]),
    });
    const r = buildFleetDigest({
      store: suite.store,
      jobs: [job("j1", "ghost")],
      windowMs: 1000,
      now: 5000,
      retentionDays: 14,
    });
    expect(r.notCompared.notSummarizable[0]).toMatchObject({ jobId: "j1", role: "predecessor" });
  });

  test("both sides unreadable produce TWO notSummarizable entries, one per role", () => {
    insertBrief({ jobId: "j1", agentMethod: "agents.ghost", createdAt: 4000, findingsJson: "{{{" });
    insertBrief({ jobId: "j1", agentMethod: "agents.ghost", createdAt: 4500, findingsJson: "}}}" });
    const r = buildFleetDigest({
      store: suite.store,
      jobs: [job("j1", "ghost")],
      windowMs: 1000,
      now: 5000,
      retentionDays: 14,
    });
    expect(r.notCompared.notSummarizable).toHaveLength(2);
    expect(r.notCompared.notSummarizable).toContainEqual(
      expect.objectContaining({ jobId: "j1", role: "current" }),
    );
    expect(r.notCompared.notSummarizable).toContainEqual(
      expect.objectContaining({ jobId: "j1", role: "predecessor" }),
    );
    expect(r.jobs).toEqual([]);
    expect(r.notCompared.firstObservation).toEqual([]);
    expect(r.notCompared.noBriefInWindow).toEqual([]);
    expect(r.notCompared.agentChanged).toEqual([]);
  });

  test("a job repointed at a different agent is NOT diffed across shapes", () => {
    insertBrief({
      jobId: "j1",
      agentMethod: "agents.catchup",
      createdAt: 4000,
      findings: catchupFindings(),
    });
    insertBrief({
      jobId: "j1",
      agentMethod: "agents.ghost",
      createdAt: 4500,
      findings: ghostFindings(["p1"]),
    });
    const r = buildFleetDigest({
      store: suite.store,
      jobs: [job("j1", "ghost")],
      windowMs: 1000,
      now: 5000,
      retentionDays: 14,
    });
    expect(r.jobs).toEqual([]);
    expect(r.notCompared.agentChanged).toEqual([
      { jobId: "j1", from: "agents.catchup", to: "agents.ghost", configured: true },
    ]);
    // NOT in notSummarizable: both briefs read fine, the comparison is what failed.
    expect(r.notCompared.notSummarizable).toEqual([]);
  });

  test("SPEC § 1: differing markdown with identical findings is UNCHANGED", () => {
    // The whole basis of the design. A synthesized brief differs run to run on an unchanged index,
    // so if this ever reports "changed" the comparison has drifted onto brief_markdown.
    const findings = ghostFindings(["p1"]);
    insertBrief({
      jobId: "j1",
      agentMethod: "agents.ghost",
      createdAt: 4000,
      findings,
      markdown: "# One phrasing",
    });
    insertBrief({
      jobId: "j1",
      agentMethod: "agents.ghost",
      createdAt: 4500,
      findings,
      markdown: "# Totally different prose",
    });
    const r = buildFleetDigest({
      store: suite.store,
      jobs: [job("j1", "ghost")],
      windowMs: 1000,
      now: 5000,
      retentionDays: 14,
    });
    expect(r.jobs[0]?.status).toBe("unchanged");
  });

  test("comparisonSpanMs is the pair's span, not the window", () => {
    insertBrief({
      jobId: "j1",
      agentMethod: "agents.ghost",
      createdAt: 1000,
      findings: ghostFindings([]),
    });
    insertBrief({
      jobId: "j1",
      agentMethod: "agents.ghost",
      createdAt: 4500,
      findings: ghostFindings(["p1"]),
    });
    const r = buildFleetDigest({
      store: suite.store,
      jobs: [job("j1", "ghost")],
      windowMs: 1000,
      now: 5000,
      retentionDays: 14,
    });
    expect(r.jobs[0]?.comparisonSpanMs).toBe(3500);
    expect(r.windowMs).toBe(1000);
  });
});

import { describe, expect, it } from "bun:test";
import {
  type PanicStepName,
  projectPlan,
  projectRun,
  renderPlan,
  renderRun,
} from "./panic-render.ts";

const ZERO: Record<PanicStepName, number> = {
  lan_stop: 0,
  chatops_stop: 0,
  http_bearers: 0,
  delegations: 0,
  federation_grants: 0,
  lan_pairings: 0,
  identity_key: 0,
  signing_keys: 0,
};

describe("projectPlan / projectRun: malformed gateway answers", () => {
  it("a non-object plan projects to an empty inventory", () => {
    for (const v of [null, "x", 7, ["a"]]) {
      expect(projectPlan(v)).toEqual({
        counts: ZERO,
        peers: [],
        policyAnchor: false,
        selfFingerprint: null,
        rotation: [],
      });
    }
  });

  it("wrong-typed fields fall back field by field (strings to empty, numbers to zero)", () => {
    const inv = projectPlan({
      counts: { lan_stop: "3", http_bearers: Number.NaN, delegations: 2 },
      peers: [{ peerId: 1, name: "laptop", fingerprint: null }, "junk"],
      policyAnchor: "yes",
      selfFingerprint: 42,
      rotation: { service: "github" },
    });
    expect(inv.counts.lan_stop).toBe(0);
    expect(inv.counts.http_bearers).toBe(0);
    expect(inv.counts.delegations).toBe(2);
    expect(inv.peers).toEqual([
      { peerId: "", name: "laptop", fingerprint: "" },
      { peerId: "", name: "", fingerprint: "" },
    ]);
    expect(inv.policyAnchor).toBe(false);
    expect(inv.selfFingerprint).toBeNull();
    expect(inv.rotation).toEqual([]);
  });

  it("a non-object run reads as failed, unaudited and empty", () => {
    const r = projectRun(undefined);
    expect(r.runId).toBe("");
    expect(r.steps).toEqual([]);
    expect(r.anyFailed).toBe(true);
    expect(r.summaryAudited).toBe(false);
    expect(r.selfFingerprint).toBeNull();
    expect(r.restore).toEqual([]);
    expect(r.notes).toEqual([]);
    expect("shareOldFingerprint" in r).toBe(false);
  });

  it("an unknown outcome reads as failed; non-string text lines and a non-string fingerprint are dropped", () => {
    const r = projectRun({
      runId: "run-2",
      steps: [{ step: "lan_stop", outcome: "maybe", count: "1", error: 5 }, null],
      anyFailed: false,
      restore: ["keep", 3, null],
      notes: "not a list",
      shareOldFingerprint: 12,
    });
    expect(r.steps[0]).toEqual({ step: "lan_stop", outcome: "failed", count: 0 });
    expect(String(r.steps[1]?.step)).toBe("");
    expect(r.steps[1]?.outcome).toBe("failed");
    expect(r.steps[1]?.count).toBe(0);
    expect(r.anyFailed).toBe(false);
    expect(r.restore).toEqual(["keep"]);
    expect(r.notes).toEqual([]);
    expect(r.shareOldFingerprint).toBeUndefined();
  });
});

describe("renderPlan: empty sections", () => {
  it("no rotation, no peers, no anchor: says so and prints no Notes section", () => {
    const text = renderPlan(projectPlan({ selfFingerprint: "ab".repeat(16) }));
    expect(text).toContain("(no connector credentials are stored here)");
    expect(text).not.toContain("Notes:");
    expect(text).not.toContain("nimbus policy freeze");
    expect(text).toContain(`This machine's fingerprint: ${"ab".repeat(16)}`);
  });

  it("a peer with no pairing left is listed as grant only", () => {
    const text = renderPlan(
      projectPlan({ peers: [{ peerId: "peer:x", name: "desk", fingerprint: "" }] }),
    );
    expect(text).toContain("Notes:");
    expect(text).toContain("desk (no pairing left, grant only)");
  });
});

describe("renderRun: sparse results", () => {
  it("an empty run: nothing to restore, an unaudited summary, no share or self note", () => {
    const text = renderRun(projectRun({ runId: "run-3", anyFailed: false }));
    expect(text).toContain("Nimbus panic run run-3\n");
    expect(text).not.toContain("SOME STEPS FAILED");
    expect(text).toContain("(nothing to restore)");
    expect(text).toContain("- The summary audit row could not be written.");
    expect(text).not.toContain("Tell the people you share with");
    expect(text).not.toContain("old fingerprint");
    expect(text).toContain("(no connector credentials are stored here)");
  });

  it("an unknown step name is shown as itself; indented notes keep their indent", () => {
    const text = renderRun(
      projectRun({
        runId: "run-4",
        steps: [{ step: "future_step", outcome: "done", count: 1 }],
        anyFailed: false,
        summaryAudited: true,
        peers: [{ peerId: "peer:y", name: "nas", fingerprint: "cd".repeat(16) }],
      }),
    );
    expect(text).toMatch(/future_step\s+future_step\s+done\s+1/);
    expect(text).toContain(`  nas  ${"cd".repeat(16)}`);
    expect(text).not.toContain("- The summary audit row could not be written.");
  });
});

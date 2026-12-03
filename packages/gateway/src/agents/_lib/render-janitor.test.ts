import { describe, expect, test } from "bun:test";
import type { JanitorBrief } from "./findings.ts";
import { renderJanitor } from "./render.ts";

const BASE: Omit<
  JanitorBrief,
  "gaps" | "idle" | "proposalSuppressed" | "peersClear" | "peersTouched"
> = {
  kind: "janitor",
  agentVersion: 1,
  generatedAt: 1_700_000_000_000,
  latencyMs: 700,
  query: { resourceRef: "i-12345", idleDays: 14 },
  cleanupAction: null,
};

describe("renderJanitor — nobody's answer to go on", () => {
  // With --allow-gaps and no usable answer (every teammate gapped, none paired, or an invalid
  // ref), the brief is neither idle nor suppressed and nobody touched it. It used to print an
  // empty "Still in use:" list.
  test("says it cannot tell, and still shows why", () => {
    const md = renderJanitor({
      ...BASE,
      gaps: [{ category: "missing_connector", detail: "peer Alice: rate_limited" }],
      idle: false,
      proposalSuppressed: false,
      peersClear: 0,
      peersTouched: [],
    });
    expect(md).toContain(
      "_no teammate's answer to go on — cannot tell whether it is still in use_",
    );
    expect(md).not.toContain("Still in use:");
    expect(md).toContain("## Gaps");
    expect(md).toContain("peer Alice: rate_limited");
  });

  test("a touch still lists who", () => {
    const md = renderJanitor({
      ...BASE,
      gaps: [],
      idle: false,
      proposalSuppressed: false,
      peersClear: 0,
      peersTouched: [{ peerId: "peer:aa", who: "Alice", lastSeenDaysAgo: 2 }],
    });
    expect(md).toContain("Still in use:");
    expect(md).toContain("Alice: last seen 2d ago");
  });
});

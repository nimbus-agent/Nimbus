// packages/gateway/src/egress/egress-source-type.test.ts
import { describe, expect, test } from "bun:test";
import {
  EGRESS_SOURCE_TYPES,
  isMarkerSourceType,
  MARKER_SOURCE_TYPES,
} from "./egress-source-type.ts";

describe("EGRESS_SOURCE_TYPES — frozen union", () => {
  // IDENTITY assertion, never a length check: widening the union must show up as a diff on this
  // line. Widening is NOT a chain break (verifyEgressChain recomputes each row's hash from that
  // row's own stored source_type, never from this union's current definition) — it's frozen because
  // a value written today is permanent in the data and isMarkerSourceType depends on the set being
  // known and closed. See the doc comment on EGRESS_SOURCE_TYPES.
  //
  // `mcp` is the NINTH member, added deliberately in the agents-as-MCP-tools work — the review
  // moment this assertion exists to force. It did NOT reuse `session` with a reserved `method` (the
  // freeze note's original prescription) because `session` must keep claiming `none` coverage until
  // its own appenders land; see the rewritten header on EGRESS_SOURCE_TYPES and I29 in
  // docs/SECURITY-INVARIANTS.md.
  //
  // `http` is the TENTH, added when agent briefs became reachable over the local HTTP API. Same
  // review moment, same rejected shortcut (`session` again), plus one reason of its own: it is
  // named for the VERIFIABLE TRANSPORT rather than a caller-declared client kind, so folding it
  // into `mcp` would have merged two different attribution strengths under one permanent string.
  //
  // `outcome` is the ELEVENTH, and the first admitted as a MARKER rather than an egress class. It
  // records how a targeted fetch ended, which the authorising row structurally cannot say: that row
  // is appended BEFORE the connector call, so its `result_status` is an authorisation decision.
  //
  // `chatops` is the TWELFTH, and an EGRESS class rather than a marker — an outbound Slack/Teams
  // post. It is a STRONGER claim than `mcp`/`http`, not weaker: those hand a brief to a LOCAL
  // process, whereas a chat post genuinely leaves the machine to a third-party server.
  //
  // `browser` is the THIRTEENTH, and an EGRESS class rather than a marker — an outbound request
  // made by the computer-use browser lane. Like `chatops` and unlike `mcp`/`http`, it is NOT
  // narrower than its name: every request the driven browser makes passes through the one
  // decorated `BrowserContext`.
  //
  // `tool` is the FOURTEENTH, and an EGRESS class rather than a marker — an outbound request a
  // runtime-generated tool made through the broker (S2 runtime tool generation). Its
  // `COVERAGE_CLASSES` entry first landed at `"none"`, while `tool-egress.ts` had no production
  // caller; it is `per-call` now that `toolgen-broker.ts` appends before every brokered request.
  //
  // `iac_cost` is the SIXTEENTH, an EGRESS class: the sandboxed Infracost child's price lookups for
  // a scrubbed Terraform plan (Phase 8 S5c), one row before each spawn.
  //
  // `clip_fetch` is the SEVENTEENTH, an EGRESS class: a gateway-side PDF download for a web clip.
  //
  // `credential` is the EIGHTEENTH, an EGRESS class: a request to AWS STS for one run's temporary credential.
  //
  // `share` is the NINETEENTH, an EGRESS class: a request the share feature makes to a web address, or a
  // connector read of a replayed share.
  test("is exactly these nineteen members, in this order", () => {
    expect(EGRESS_SOURCE_TYPES).toEqual([
      "task",
      "prune",
      "session",
      "sync",
      "model",
      "peer",
      "mcp",
      "boot",
      "degraded",
      "http",
      "outcome",
      "chatops",
      "browser",
      "tool",
      "registry",
      "iac_cost",
      "clip_fetch",
      "credential",
      "share",
    ]);
  });

  test("marker types are the four bookkeeping classes", () => {
    expect([...MARKER_SOURCE_TYPES].sort()).toEqual(["boot", "degraded", "outcome", "prune"]);
  });

  test("outcome is a MARKER, so it can never be counted as outbound egress", () => {
    // The whole argument for admitting an eleventh member. An outcome row is
    // bookkeeping about an outbound call the ledger has ALREADY counted;
    // counting it again would double every targeted fetch.
    expect(isMarkerSourceType("outcome")).toBe(true);
  });

  test("isMarkerSourceType: markers true, egress-bearing false, unknown false", () => {
    expect(isMarkerSourceType("prune")).toBe(true);
    expect(isMarkerSourceType("boot")).toBe(true);
    expect(isMarkerSourceType("degraded")).toBe(true);
    expect(isMarkerSourceType("task")).toBe(false);
    expect(isMarkerSourceType("model")).toBe(false);
    // `mcp` rows are real egress (a brief handed to a client's model), never bookkeeping.
    expect(isMarkerSourceType("mcp")).toBe(false);
    // Same for `http` — the transport differs, the disclosure does not.
    expect(isMarkerSourceType("http")).toBe(false);
    // `chatops` rows are real egress too — a post that genuinely left the machine, not bookkeeping.
    expect(isMarkerSourceType("chatops")).toBe(false);
    // An unrecognized value must NOT be treated as a marker — an unknown row counts as egress.
    expect(isMarkerSourceType("wat")).toBe(false);
  });
});

describe("browser source type", () => {
  test("browser is a source type and is NOT a marker", () => {
    expect(EGRESS_SOURCE_TYPES).toContain("browser");
    expect(isMarkerSourceType("browser")).toBe(false);
  });
});

describe("tool source type", () => {
  test("tool is a source type and is NOT a marker", () => {
    expect(EGRESS_SOURCE_TYPES).toContain("tool");
    expect(isMarkerSourceType("tool")).toBe(false);
  });
});

describe("iac_cost source type", () => {
  test("iac_cost is a source type and is NOT a marker", () => {
    expect(EGRESS_SOURCE_TYPES).toContain("iac_cost");
    expect(isMarkerSourceType("iac_cost")).toBe(false);
  });
});

describe("clip_fetch source type", () => {
  test("clip_fetch is a source type and is NOT a marker", () => {
    expect(EGRESS_SOURCE_TYPES).toContain("clip_fetch");
    expect(isMarkerSourceType("clip_fetch")).toBe(false);
  });
});

describe("share source type", () => {
  test("share is a source type and is NOT a marker", () => {
    expect(EGRESS_SOURCE_TYPES).toContain("share");
    expect(isMarkerSourceType("share")).toBe(false);
  });
});

// packages/gateway/src/egress/egress-coverage.test.ts
import { describe, expect, test } from "bun:test";
import {
  ALL_NONE_COVERAGE,
  COVERAGE_CLASSES,
  type CoverageVector,
  parseCoverage,
  serializeCoverage,
  THIS_BINARY_COVERAGE,
  weakestCoverage,
} from "./egress-coverage.ts";

const NONE: CoverageVector = {
  browser: "none",
  chatops: "none",
  task: "none",
  mcp: "none",
  http: "none",
  session: "none",
  sync: "none",
  model: "none",
  peer: "none",
  registry: "none",
  tool: "none",
  iac_cost: "none",
  clip_fetch: "none",
  credential: "none",
  share: "none",
};

/**
 * The canonical serialization of `THIS_BINARY_COVERAGE`, spelled out literally so a change to
 * `COVERAGE_CLASSES` (which IS the wire order) shows up as a diff here rather than being absorbed
 * by a round-trip through `serializeCoverage`.
 *
 * Every hardcoded coverage string in this file must list EVERY class. A string that omits one
 * makes `parseCoverage` return `null` for the MISSING-class reason, which would let a test that
 * targets some other defect keep passing while exercising nothing.
 *
 * `browser` heads the string because the array is key-sorted and `browser` < `chatops`; `tool`
 * trails it for the same reason (`"task" < "tool"`).
 */
const CANONICAL =
  "browser=per-run;chatops=per-call;clip_fetch=per-call;credential=per-call;http=per-call;iac_cost=per-run;mcp=per-call;model=per-call;peer=none;registry=per-call;session=none;share=per-call;sync=per-run;task=per-call;tool=per-call";

/** The six-class string every binary before the `http` class wrote. See the blackout test below. */
const PRE_HTTP_MARKER = "mcp=per-call;model=none;peer=none;session=none;sync=none;task=per-call";

describe("coverage vector", () => {
  test("this binary observes gated actions, externally-originated briefs, sync runs, and remote-synthesized briefs — nothing else", () => {
    // `mcp` and `http` are per-call because ONE appender (`recordAgentBriefEgress`) serves both
    // transports and its dispatcher condition ships alongside this entry. `sync` is `per-run`
    // (weaker than per-call) because its ONE appender (`egress/sync-egress.ts`'s
    // `recordSyncEgress`) backs FIVE callers with different shapes: `sync/scheduler.ts` appends
    // once per paginated RUN (many upstream calls per row), `sync/targeted-fetch.ts` appends once
    // per CALL, `multimodal/cloud-url-resolver.ts` appends once before the credentialed round-trip
    // that resolves a Photos/OneDrive byte URL, `multimodal/cloud-bytes.ts` appends once per
    // cloud byte-fetch ATTEMPT — so one Photos candidate contributes two rows for its two real
    // requests — and `ipc/connector-rpc-handlers/auth-verify.ts`'s `verifyBeforeStoreWithScopes` appends
    // once before the pre-store credential probe sent to github/gitlab/bitbucket/jira/jenkins.
    // The vector reports the weakest of the six, matching how `weakestCoverage` merges
    // markers from different binaries. `model` is per-call and now backed by FOUR appenders: the
    // route-table provider wrapper (`egress/model-egress.ts`'s `wrapLedgeredProvider`, applied at
    // `LlmRegistry.addRoute`), the Mastra engine agent (`egress/mastra-model-egress.ts`'s
    // `wrapLedgeredMastraModel`, since that agent resolves its model outside the route table),
    // remote embeddings (`egress/embedding-egress.ts`'s `wrapLedgeredEmbedder`, at each embedding
    // pipeline construction site), and vision (`egress/vlm-egress.ts`'s `wrapLedgeredVlm`, over
    // every `VlmProvider.describe` call). The class carries no NAMED exclusion — a local provider,
    // a locally-run Mastra model, a local embedder, or a local VLM each append nothing by design,
    // not as a gap.
    // Every other class stays `none` until its appender lands — raising an entry on the strength of
    // an unwired seam would be a claim with no code behind it, which is the exact defect this vector
    // prevents. `browser` is the worked example OF THAT RULE BEING FOLLOWED, in both directions: it
    // was raised early once, on the reasoning that its driver's commit would follow immediately, and
    // was restored to `"none"` when that driver was re-planned mid-slice. It is `"per-run"` now
    // because `egress/browser-egress.ts`'s `wrapLedgeredBrowserContext` finally has a production
    // caller — `computer-use/cu-lanes/browser.ts`'s `openBrowserLane` — landed in the same commit.
    expect(THIS_BINARY_COVERAGE).toEqual({
      browser: "per-run",
      chatops: "per-call",
      task: "per-call",
      mcp: "per-call",
      http: "per-call",
      session: "none",
      sync: "per-run",
      model: "per-call",
      peer: "none",
      registry: "per-call",
      // "per-call", raised from "none" in the same commit that gives `tool-egress.ts`'s appender a
      // reachable caller: `toolgen/toolgen-client.ts`'s `spawnGeneratedTool` wires
      // `ToolgenBroker.handleFetch` onto the spawned tool's stdio protocol.
      tool: "per-call",
      // "per-run", raised with the Infracost runner's wiring into the approval (Phase 8 S5c).
      iac_cost: "per-run",
      // "per-call", raised with `clips/pdf/pdf-fetch.ts`, the one caller of its appender.
      clip_fetch: "per-call",
      credential: "per-call",
      // "per-call", raised with both callers of its appender: `share/share-fetch.ts`, and
      // `ipc/share-rpc.ts` for a replayed step.
      share: "per-call",
    });
  });

  test("COVERAGE_CLASSES stays key-sorted, with browser at the head", () => {
    // The array IS the wire format: serializeCoverage maps over it to build the canonical string
    // stored in a boot marker's HASHED source_id. A non-sorted array would still typecheck and
    // still round-trip within one binary — and would produce a different canonical string from any
    // other binary that sorted correctly, silently splitting the fleet.
    expect([...COVERAGE_CLASSES]).toEqual([
      "browser",
      "chatops",
      "clip_fetch",
      "credential",
      "http",
      "iac_cost",
      "mcp",
      "model",
      "peer",
      "registry",
      "session",
      "share",
      "sync",
      "task",
      "tool",
    ]);
    expect([...COVERAGE_CLASSES]).toEqual([...COVERAGE_CLASSES].sort());
  });

  test("ALL_NONE_COVERAGE covers the new class too", () => {
    // It is the contribution of an UNPARSEABLE marker. A class missing from it would not typecheck,
    // but this pins the intent: the all-none vector must stay total as the union grows.
    expect(ALL_NONE_COVERAGE).toEqual(NONE);
  });

  test("a pre-http marker does not parse — the accepted `nimbus prove` blackout", () => {
    // parseCoverage rejects a vector MISSING a known class, so every marker written by a binary
    // older than this one now yields null, the caller substitutes ALL_NONE_COVERAGE, and any
    // `prove` window spanning the upgrade reads `indeterminate` on EVERY class.
    //
    // Asserted rather than merely documented because it is a real operational consequence someone
    // will hit and want "fixed". Softening parseCoverage to tolerate it would let an old marker
    // contribute understated-but-plausible coverage — the forward-compatibility failure the
    // strictness exists to prevent. This is the fail-safe direction. Do not relax it.
    expect(parseCoverage(PRE_HTTP_MARKER)).toBeNull();
    // ...and the reason is genuinely the missing class, not some unrelated malformation: the same
    // string with every class missing from this fixture (`http`, `chatops`, `browser`, and now
    // `tool` too) restored parses fine.
    expect(
      parseCoverage(
        `browser=none;chatops=none;clip_fetch=none;credential=none;http=none;iac_cost=none;${PRE_HTTP_MARKER};registry=none;share=none;tool=none`,
      ),
    ).not.toBeNull();
  });

  test("serialize is stable and key-sorted", () => {
    expect(serializeCoverage(THIS_BINARY_COVERAGE)).toBe(CANONICAL);
  });

  test("parse round-trips serialize", () => {
    expect(parseCoverage(serializeCoverage(THIS_BINARY_COVERAGE))).toEqual(THIS_BINARY_COVERAGE);
  });

  test("parse returns null on malformed input rather than guessing", () => {
    expect(parseCoverage("")).toBeNull();
    expect(parseCoverage("task=banana")).toBeNull();
    expect(parseCoverage("task=per-call")).toBeNull(); // missing classes
    // A COMPLETE vector whose only defect is an unrecognized granularity — so the rejection is
    // provably about the granularity, not about a class being absent.
    expect(parseCoverage(CANONICAL.replace("task=per-call", "task=banana"))).toBeNull();
  });

  test("parse rejects an unknown key rather than silently ignoring it (fix 2)", () => {
    // A marker written by a NEWER binary carrying a class this one doesn't know must be REJECTED
    // (→ null → ALL_NONE_COVERAGE), not accepted with the unknown segment dropped — otherwise a
    // forward-incompatible marker would contribute real (understated) coverage instead of forcing
    // `indeterminate`.
    const withUnknownKey = `${serializeCoverage(THIS_BINARY_COVERAGE)};futureclass=per-call`;
    expect(parseCoverage(withUnknownKey)).toBeNull();
  });

  test("parse rejects a duplicate key rather than silently overwriting it (fix 2)", () => {
    const withDuplicate = `${serializeCoverage(THIS_BINARY_COVERAGE)};task=per-call`;
    expect(parseCoverage(withDuplicate)).toBeNull();
  });

  test("parse rejects an extra `=` in a segment rather than dropping the tail (fix 2)", () => {
    // "task=per-call=extra" must not silently parse as task="per-call" with "extra" discarded.
    //
    // The base string is asserted PARSEABLE first. Without that guard this test would pass
    // vacuously the moment COVERAGE_CLASSES grows and the literal below stops listing every class:
    // parseCoverage would return null because a class is MISSING, not because of the extra `=`,
    // and the property under test would go unexercised.
    expect(parseCoverage(CANONICAL)).not.toBeNull();
    const withExtraEquals = CANONICAL.replace("task=per-call", "task=per-call=extra");
    expect(withExtraEquals).toContain("task=per-call=extra");
    expect(parseCoverage(withExtraEquals)).toBeNull();
  });

  test("weakest takes the LOWEST granularity per class across binaries", () => {
    const rich: CoverageVector = {
      browser: "per-call",
      chatops: "per-call",
      task: "per-call",
      mcp: "per-call",
      http: "per-call",
      session: "per-call",
      sync: "per-run",
      model: "per-call",
      peer: "per-call",
      registry: "per-call",
      tool: "per-call",
      iac_cost: "per-call",
      clip_fetch: "per-call",
      credential: "per-call",
      share: "per-call",
    };
    expect(weakestCoverage([rich, THIS_BINARY_COVERAGE])).toEqual({
      browser: "per-run", // this binary's per-run is weaker than rich's per-call
      chatops: "per-call", // both per-call
      task: "per-call", // both per-call
      mcp: "per-call", // both per-call
      http: "per-call", // both per-call
      session: "none", // this binary saw nothing
      sync: "per-run", // both per-run
      model: "per-call", // both per-call
      peer: "none",
      registry: "per-call",
      tool: "per-call", // both per-call
      iac_cost: "per-run", // this binary's per-run is weaker than rich's per-call
      clip_fetch: "per-call", // both per-call
      credential: "per-call",
      share: "per-call",
    });
  });

  test("weakest of an empty list is all-none — claim nothing without evidence", () => {
    expect(weakestCoverage([])).toEqual(NONE);
  });
});

describe("chatops coverage class", () => {
  test("chatops sits second in sort order, right after browser — the array order is the wire format", () => {
    // Not just "is present": appending would typecheck and round-trip within one binary
    // while producing a canonical string no other binary agrees with. `chatops` headed the list
    // until `browser` joined and sorted ahead of it (`"browser" < "chatops"`).
    expect(COVERAGE_CLASSES.indexOf("chatops")).toBe(1);
    expect([...COVERAGE_CLASSES]).toEqual([...COVERAGE_CLASSES].sort());
  });

  test("this binary observes chatops per-call", () => {
    expect(THIS_BINARY_COVERAGE.chatops).toBe("per-call");
  });

  test("serialize puts chatops right after browser and parse round-trips it", () => {
    const s = serializeCoverage(THIS_BINARY_COVERAGE);
    expect(s.startsWith("browser=per-run;chatops=per-call;")).toBe(true);
    expect(parseCoverage(s)).toEqual(THIS_BINARY_COVERAGE);
  });

  test("a vector missing chatops parses as null, never a partial vector", () => {
    const withoutChatops = serializeCoverage(THIS_BINARY_COVERAGE)
      .split(";")
      .filter((seg) => !seg.startsWith("chatops="))
      .join(";");
    expect(parseCoverage(withoutChatops)).toBeNull();
  });
});

describe("browser coverage class", () => {
  test("browser is a coverage class at per-run — raised WITH its production caller, not ahead of it", () => {
    // `egress/browser-egress.ts`'s `wrapLedgeredBrowserContext` gained its production caller —
    // `computer-use/cu-lanes/browser.ts`'s `openBrowserLane` — in the same commit this entry rose
    // from "none". That ordering is the rule this vector's own preamble states for every class, and
    // this entry has already broken it once: it was raised early on the reasoning that the driver's
    // commit would follow immediately, and was restored to "none" when the driver was re-planned
    // mid-slice. `per-run`, not `per-call`: one row per (destination origin, verdict) pair, so a row
    // NAMES a host contacted rather than counting requests to it.
    expect(COVERAGE_CLASSES).toContain("browser");
    expect(THIS_BINARY_COVERAGE.browser).toBe("per-run");
  });

  test("browser sorts FIRST — membership order IS the wire format", () => {
    // `serializeCoverage` maps over COVERAGE_CLASSES to build the canonical string stored in a boot
    // marker's HASHED `source_id`. Appending instead of inserting in sort order would still typecheck,
    // still round-trip within one binary, and produce a string no other binary agrees with.
    expect([...COVERAGE_CLASSES]).toEqual([...COVERAGE_CLASSES].sort());
    expect(COVERAGE_CLASSES[0]).toBe("browser");
  });

  test("serializeCoverage leads with browser", () => {
    expect(serializeCoverage(THIS_BINARY_COVERAGE).startsWith("browser=per-run;")).toBe(true);
  });

  test("ALL_NONE_COVERAGE carries browser too", () => {
    expect(ALL_NONE_COVERAGE.browser).toBe("none");
  });
});

describe("tool coverage class", () => {
  test("tool is per-call — raised WITH its production caller, not ahead of it", () => {
    // `egress/tool-egress.ts`'s `recordToolEgress` shipped earlier with no production caller, so
    // this stayed "none" until now: `toolgen/toolgen-client.ts`'s `spawnGeneratedTool` wires
    // `ToolgenBroker.handleFetch` (which calls `recordToolEgress`) onto the spawned tool's stdio
    // protocol, giving a generated tool the ability to make a brokered request in the same commit
    // this entry rose from "none".
    expect(COVERAGE_CLASSES).toContain("tool");
    expect(THIS_BINARY_COVERAGE.tool).toBe("per-call");
  });

  test("tool sorts LAST — membership order IS the wire format", () => {
    expect([...COVERAGE_CLASSES]).toEqual([...COVERAGE_CLASSES].sort());
    expect(COVERAGE_CLASSES[COVERAGE_CLASSES.length - 1]).toBe("tool");
  });

  test("serializeCoverage trails with tool=per-call", () => {
    expect(serializeCoverage(THIS_BINARY_COVERAGE).endsWith(";tool=per-call")).toBe(true);
  });

  test("ALL_NONE_COVERAGE carries tool too, and stays none regardless of THIS_BINARY_COVERAGE", () => {
    expect(ALL_NONE_COVERAGE.tool).toBe("none");
  });
});

describe("registry coverage class", () => {
  test("registry sits between peer and session, is per-call, and is part of the wire format", () => {
    expect(COVERAGE_CLASSES.indexOf("registry")).toBe(COVERAGE_CLASSES.indexOf("peer") + 1);
    expect(COVERAGE_CLASSES.indexOf("session")).toBe(COVERAGE_CLASSES.indexOf("registry") + 1);
    expect(THIS_BINARY_COVERAGE.registry).toBe("per-call");
    expect(ALL_NONE_COVERAGE.registry).toBe("none");
    expect(serializeCoverage(THIS_BINARY_COVERAGE)).toContain(
      "peer=none;registry=per-call;session=",
    );
  });
});

describe("clip_fetch coverage class", () => {
  test("sits right after chatops and claims per-call now that pdf-fetch.ts calls its appender", () => {
    expect(COVERAGE_CLASSES.indexOf("clip_fetch")).toBe(COVERAGE_CLASSES.indexOf("chatops") + 1);
    expect(THIS_BINARY_COVERAGE.clip_fetch).toBe("per-call");
    expect(ALL_NONE_COVERAGE.clip_fetch).toBe("none");
    expect(serializeCoverage(ALL_NONE_COVERAGE)).toContain(
      "chatops=none;clip_fetch=none;credential=none;http=none",
    );
  });
});

describe("share coverage class", () => {
  test("sits between session and sync, and claims per-call now that both callers of its appender exist", () => {
    expect(serializeCoverage(THIS_BINARY_COVERAGE)).toContain(
      "session=none;share=per-call;sync=per-run",
    );
    expect(ALL_NONE_COVERAGE.share).toBe("none");
  });

  test("a share sent to a teammate's gateway stays with peer, which claims nothing", () => {
    expect(THIS_BINARY_COVERAGE.peer).toBe("none");
  });
});

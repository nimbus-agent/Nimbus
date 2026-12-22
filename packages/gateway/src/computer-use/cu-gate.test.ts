import { describe, expect, test } from "bun:test";
import { DEFAULT_NIMBUS_COMPUTER_USE_TOML } from "../config/nimbus-toml.ts";
import { deps, laneStub, openDefault, type Spy } from "./cu-gate.test-helpers.ts";
import { closeSession, isCuActionKind, openSession, runAction } from "./cu-gate.ts";

describe("openSession — refusals before consent", () => {
  test("config disabled refuses and NEVER prompts", async () => {
    const { deps: d, spy } = deps({
      config: { ...DEFAULT_NIMBUS_COMPUTER_USE_TOML, enabled: false },
    });
    const out = await openSession({ lane: "browser", navigateOrigins: [], scriptOrigins: [] }, d);
    expect(out.status).toBe("refused");
    expect(out.status === "refused" && out.code).toBe("ERR_CU_DISABLED");
    // The load-bearing half: a disabled capability must not advertise itself by prompting.
    expect(spy.approvals).toBe(0);
  });

  test("org policy disabled refuses and NEVER prompts", async () => {
    const { deps: d, spy } = deps({
      enforced: { capabilitiesDisabled: new Set(["computer_use"]) },
    });
    const out = await openSession({ lane: "browser", navigateOrigins: [], scriptOrigins: [] }, d);
    expect(out.status === "refused" && out.code).toBe("ERR_CU_POLICY_DISABLED");
    expect(spy.approvals).toBe(0);
  });

  test("a lane not in allowed_lanes refuses and NEVER prompts", async () => {
    const { deps: d, spy } = deps({
      config: { ...DEFAULT_NIMBUS_COMPUTER_USE_TOML, enabled: true, allowedLanes: [] },
    });
    const out = await openSession({ lane: "browser", navigateOrigins: [], scriptOrigins: [] }, d);
    expect(out.status === "refused" && out.code).toBe("ERR_CU_LANE_NOT_ALLOWED");
    expect(spy.approvals).toBe(0);
  });

  test("an unsafe launch policy refuses and NEVER prompts", async () => {
    const { deps: d, spy } = deps({
      assertLaunchable: () => "launch argv carries --no-sandbox",
    });
    const out = await openSession({ lane: "browser", navigateOrigins: [], scriptOrigins: [] }, d);
    expect(out.status === "refused" && out.code).toBe("ERR_CU_UNSAFE_LAUNCH");
    expect(spy.approvals).toBe(0);
  });

  test("the policy asserted before consent is the SAME OBJECT handed to openLane", async () => {
    // Invariant I35's re-verify item 2. The pre-consent assertion is only worth anything if the
    // object it cleared is the object that launches; a rebuilt-but-equal policy would let the two
    // drift the moment either construction site changed.
    const seen: { asserted: unknown; launched: unknown } = { asserted: null, launched: null };
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: d } = deps(
      {
        assertLaunchable: (p) => {
          seen.asserted = p;
          return null;
        },
        openLane: async (opts) => {
          seen.launched = opts.launch;
          return laneStub(spy);
        },
      },
      spy,
    );
    await openDefault(d);
    expect(seen.asserted).not.toBeNull();
    expect(seen.launched).toBe(seen.asserted as never);
  });

  test("an owner denial opens nothing", async () => {
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: d } = deps(
      {
        requestApproval: async () => {
          spy.approvals += 1;
          return false;
        },
      },
      spy,
    );
    const out = await openSession(
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      d,
    );
    expect(out.status).toBe("denied");
    expect(spy.actuations).toBe(0);
  });

  test("no browser installed refuses BEFORE consent", async () => {
    // The analogue of exec's `requireInstalled`: the owner is never asked to approve a session
    // that could not have started.
    const { deps: d, spy } = deps({ resolveBrowserPath: () => null });
    const out = await openSession(
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      d,
    );
    expect(out.status === "refused" && out.code).toBe("ERR_CU_NO_BROWSER");
    expect(spy.approvals).toBe(0);
  });

  test("an origin carrying a path is refused before consent, not silently widened", async () => {
    const { deps: d, spy } = deps();
    const out = await openSession(
      { lane: "browser", navigateOrigins: ["https://example.com/safe/subdir"], scriptOrigins: [] },
      d,
    );
    expect(out.status === "refused" && out.code).toBe("ERR_CU_BAD_ORIGIN");
    expect(spy.approvals).toBe(0);
  });

  test("a path-bearing scriptOrigins entry is refused before consent too (I-7)", async () => {
    const { deps: d, spy } = deps();
    const out = await openSession(
      {
        lane: "browser",
        navigateOrigins: ["https://example.com"],
        scriptOrigins: ["https://api.example.com/v1"],
      },
      d,
    );
    expect(out.status === "refused" && out.code).toBe("ERR_CU_BAD_ORIGIN");
    expect(spy.approvals).toBe(0);
  });

  test("the owner approves NORMALISED origins, not the raw strings", async () => {
    // Placement matters: normalising after approval would show the owner one string and enforce
    // another. Assert on what the prompt actually received.
    let seen: readonly string[] = [];
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: d } = deps(
      {
        requestApproval: async (input: unknown) => {
          seen = (input as { navigateOrigins: readonly string[] }).navigateOrigins;
          spy.approvals += 1;
          return true;
        },
      },
      spy,
    );
    await openSession(
      { lane: "browser", navigateOrigins: ["https://Example.com/"], scriptOrigins: [] },
      d,
    );
    expect(seen).toEqual(["https://example.com"]);
  });

  test("a zero maxActions bound is refused BEFORE consent (I-2)", async () => {
    const { deps: d, spy } = deps();
    const out = await openSession(
      {
        lane: "browser",
        navigateOrigins: ["https://example.com"],
        scriptOrigins: [],
        maxActions: 0,
      },
      d,
    );
    expect(out.status === "refused" && out.code).toBe("ERR_CU_BAD_BOUNDS");
    expect(spy.approvals).toBe(0);
  });

  test("a NaN maxWallClockMs bound is refused BEFORE consent (I-2)", async () => {
    const { deps: d, spy } = deps();
    const out = await openSession(
      {
        lane: "browser",
        navigateOrigins: ["https://example.com"],
        scriptOrigins: [],
        maxWallClockMs: Number.NaN,
      },
      d,
    );
    expect(out.status === "refused" && out.code).toBe("ERR_CU_BAD_BOUNDS");
    expect(spy.approvals).toBe(0);
  });

  test("a launch failure AFTER approval records failed_after_approval, not refused_before_consent", async () => {
    // An auditor reading `refused_before_consent` concludes nothing was approved. Here the owner
    // approved and a browser very nearly started.
    const { deps: d, db } = deps({
      openLane: async () => {
        throw new Error("profile directory locked");
      },
    });
    const out = await openSession(
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      d,
    );
    expect(out.status).toBe("refused");
    const row = db
      .query<{ hitl_status: string; action_json: string }, []>(
        `SELECT hitl_status, action_json FROM audit_log WHERE action_type='computer.session' ORDER BY id DESC LIMIT 1`,
      )
      .get();
    expect(row?.hitl_status).toBe("approved");
    expect(row?.action_json).toContain("failed_after_approval");
  });

  test("a registration failure AFTER a successful launch closes the leaked lane (I-4a)", async () => {
    // Same db, same deterministic `newId` ("id-1") across two `openSession` calls: the SECOND
    // call's `insertSession` collides on `cu_session`'s PRIMARY KEY. The second call's lane DID
    // start (its `openLane` succeeded) before that failure, so nothing else could ever close it
    // without this fix.
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: d } = deps({}, spy);
    const first = await openSession(
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      d,
    );
    expect(first.status).toBe("open");
    expect(spy.closes).toBe(0);

    const second = await openSession(
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      d,
    );
    expect(second.status).toBe("refused");
    expect(second.status === "refused" && second.code).toBe("ERR_CU_LAUNCH_FAILED");
    expect(spy.closes).toBe(1);
  });
});

describe("isCuActionKind (M-14)", () => {
  test("accepts every real kind and rejects anything else", () => {
    for (const k of ["click", "type", "navigate", "read", "screenshot", "download"]) {
      expect(isCuActionKind(k)).toBe(true);
    }
    expect(isCuActionKind("delete_everything")).toBe(false);
    expect(isCuActionKind(42)).toBe(false);
    expect(isCuActionKind(null)).toBe(false);
    expect(isCuActionKind(undefined)).toBe(false);
  });
});

describe("closeSession", () => {
  test("closes the lane, evicts the session, and persists closed_at/close_reason", async () => {
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: d, db } = deps({}, spy);
    const sessionId = await openDefault(d);
    const out = await closeSession(sessionId, d);
    expect(out.status).toBe("closed");
    expect(spy.closes).toBe(1);
    const row = db
      .query<{ closed_at: number | null; close_reason: string | null }, [string]>(
        `SELECT closed_at, close_reason FROM cu_session WHERE id = ?`,
      )
      .get(sessionId);
    expect(row?.closed_at).not.toBeNull();
    expect(row?.close_reason).toBe("owner");
    await expect(runAction({ sessionId, kind: "read" }, d)).rejects.toThrow();
  });

  test("closing an unknown/already-closed session returns not_found rather than throwing", async () => {
    const { deps: d } = deps();
    const out = await closeSession("nonexistent-session-id", d);
    expect(out.status).toBe("not_found");
  });

  test("closing an already-closed session a second time also returns not_found", async () => {
    const { deps: d } = deps();
    const sessionId = await openDefault(d);
    const first = await closeSession(sessionId, d);
    expect(first.status).toBe("closed");
    const second = await closeSession(sessionId, d);
    expect(second.status).toBe("not_found");
  });
});

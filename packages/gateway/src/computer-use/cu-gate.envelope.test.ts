import { describe, expect, test } from "bun:test";
import { DEFAULT_NIMBUS_COMPUTER_USE_TOML } from "../config/nimbus-toml.ts";
import { deps, openDefault, type Spy } from "./cu-gate.test-helpers.ts";
import { runAction } from "./cu-gate.ts";

describe("runAction — the envelope", () => {
  test("an out-of-envelope navigation is REFUSED, never prompted", async () => {
    // Spec § 4.2, the single most important anti-fatigue property.
    const { deps: d, spy } = deps();
    const sessionId = await openDefault(d);
    const before = spy.approvals;
    const out = await runAction({ sessionId, kind: "navigate", url: "https://evil.com" }, d);
    expect(out.outcome).toBe("refused_out_of_envelope");
    expect(spy.approvals).toBe(before); // ZERO additional prompts
    expect(spy.actuations).toBe(0);
  });

  test("a successful in-envelope navigate is admitted and actuates (I-7)", async () => {
    const { deps: d, spy } = deps();
    const sessionId = await openDefault(d);
    const out = await runAction({ sessionId, kind: "navigate", url: "https://example.com/" }, d);
    // Same-origin navigation classifies as `observing` (cu-classify.ts) -> no per-action prompt.
    expect(out.outcome).toBe("actuated");
    expect(spy.actuations).toBe(1);
    expect(spy.approvals).toBe(1); // only the envelope approval, none for this action
  });

  test("an actuating action prompts and a denial actuates nothing", async () => {
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    let first = true;
    const { deps: d } = deps(
      {
        requestApproval: async () => {
          spy.approvals += 1;
          if (first) {
            first = false;
            return true;
          }
          return false;
        },
      },
      spy,
    );
    const sessionId = await openDefault(d);
    const out = await runAction({ sessionId, kind: "click", selector: "#submit" }, d);
    expect(out.outcome).toBe("denied_by_owner");
    expect(spy.actuations).toBe(0);
  });

  test("an unanswered ACTION prompt is `no_answer`, not denied_by_owner, and actuates nothing", async () => {
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    let first = true;
    const { deps: d } = deps(
      {
        requestApproval: async () => {
          if (first) {
            first = false;
            return true;
          }
          return "no_answer";
        },
      },
      spy,
    );
    const sessionId = await openDefault(d);
    const out = await runAction({ sessionId, kind: "click", selector: "#submit" }, d);
    expect(out.outcome).toBe("no_answer");
    expect(spy.actuations).toBe(0);
  });

  test("an approval is SINGLE-USE — an identical second action re-prompts", async () => {
    const { deps: d, spy } = deps();
    const sessionId = await openDefault(d);
    const after = spy.approvals;
    await runAction({ sessionId, kind: "click", selector: "#submit" }, d);
    await runAction({ sessionId, kind: "click", selector: "#submit" }, d);
    expect(spy.approvals).toBe(after + 2);
  });

  test("exhausting the budget TERMINATES rather than prompting to extend", async () => {
    const { deps: d } = deps({
      config: {
        ...DEFAULT_NIMBUS_COMPUTER_USE_TOML,
        enabled: true,
        allowedLanes: ["browser"],
        maxActions: 1,
      },
    });
    const sessionId = await openDefault(d);
    await runAction({ sessionId, kind: "read" }, d);
    const out = await runAction({ sessionId, kind: "read" }, d);
    expect(out.outcome).toBe("terminated_budget");
  });

  test("a wall-clock termination fires once the clock has actually advanced past the budget (I-7)", async () => {
    // `now` pinned at a constant can never elapse — a mutable clock lets the test advance time
    // BETWEEN calls without relying on real wall-clock delay.
    let clock = 1000;
    const { deps: d } = deps({
      config: {
        ...DEFAULT_NIMBUS_COMPUTER_USE_TOML,
        enabled: true,
        allowedLanes: ["browser"],
        maxWallClockMs: 100,
      },
      now: () => clock,
    });
    const sessionId = await openDefault(d); // approvedAt = 1000
    clock = 1000 + 500; // well past the 100ms budget
    const out = await runAction({ sessionId, kind: "read" }, d);
    expect(out.outcome).toBe("terminated_wall_clock");
  });

  test("terminating a session for budget exhaustion closes the lane, evicts it, and persists closed_at/close_reason (I-4/NEW-3)", async () => {
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: d, db } = deps(
      {
        config: {
          ...DEFAULT_NIMBUS_COMPUTER_USE_TOML,
          enabled: true,
          allowedLanes: ["browser"],
          maxActions: 1,
        },
      },
      spy,
    );
    const sessionId = await openDefault(d);
    await runAction({ sessionId, kind: "read" }, d);
    expect(spy.closes).toBe(0);
    await runAction({ sessionId, kind: "read" }, d); // terminates: budget exhausted
    expect(spy.closes).toBe(1);
    // The session is now GONE — a third call finds nothing to drive, rather than repeating the
    // termination outcome forever against a browser that no longer exists.
    await expect(runAction({ sessionId, kind: "read" }, d)).rejects.toThrow();
    // NEW-3: before this fix, NOTHING ever wrote closed_at/close_reason in production — the V57
    // replay table reported every terminated session as still open.
    const row = db
      .query<{ closed_at: number | null; close_reason: string | null }, [string]>(
        `SELECT closed_at, close_reason FROM cu_session WHERE id = ?`,
      )
      .get(sessionId);
    expect(row?.closed_at).not.toBeNull();
    expect(row?.close_reason).toBe("terminated_budget");
  });

  test("a budget termination records classification=null and the REAL reason, never a fabricated one (M-9/M-10)", async () => {
    const { deps: d, db } = deps({
      config: {
        ...DEFAULT_NIMBUS_COMPUTER_USE_TOML,
        enabled: true,
        allowedLanes: ["browser"],
        maxActions: 1,
      },
    });
    const sessionId = await openDefault(d);
    await runAction({ sessionId, kind: "read" }, d);
    await runAction({ sessionId, kind: "read" }, d); // terminates
    const row = db
      .query<{ action_json: string }, []>(
        `SELECT action_json FROM audit_log WHERE action_type='computer.action' ORDER BY id DESC LIMIT 1`,
      )
      .get();
    const payload = JSON.parse(row?.action_json ?? "{}") as {
      classification: unknown;
      terminationReason: unknown;
    };
    expect(payload.classification).toBeNull();
    expect(payload.terminationReason).toBe("budget");
  });

  test("a config/policy change mid-session TERMINATES a live session using the CURRENT deps (I-3.1), but writes to the session's OPEN-TIME deps (I-3.2)", async () => {
    const spyA: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: depsA, db: dbA } = deps({}, spyA);
    const sessionId = await openDefault(depsA);

    // A SEPARATE deps object — a different db, config now disabled — simulating Task 11
    // constructing a fresh `CuGateDeps` per request while the org policy tightened in between.
    const spyB: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: depsB, db: dbB } = deps(
      { config: { ...DEFAULT_NIMBUS_COMPUTER_USE_TOML, enabled: false } },
      spyB,
    );

    const out = await runAction({ sessionId, kind: "read" }, depsB);
    expect(out.outcome).toBe("terminated_policy");

    // The record follows the SESSION (dbA), never the caller (dbB).
    const rowsA = dbA
      .query<{ n: number }, []>(
        `SELECT COUNT(*) AS n FROM audit_log WHERE action_type='computer.action'`,
      )
      .get()?.n;
    const rowsB = dbB
      .query<{ n: number }, []>(
        `SELECT COUNT(*) AS n FROM audit_log WHERE action_type='computer.action'`,
      )
      .get()?.n;
    expect(rowsA).toBe(1);
    expect(rowsB ?? 0).toBe(0);

    // The lane that was ACTUALLY registered (A's) is the one that gets closed — never B's, since
    // B never opened anything.
    expect(spyA.closes).toBe(1);
    expect(spyB.closes).toBe(0);

    // The session is gone: a further action against it (from either deps) finds nothing live.
    await expect(runAction({ sessionId, kind: "read" }, depsA)).rejects.toThrow();
  });

  test("the owner removing this session's lane from allowed_lanes mid-session TERMINATES it too (review finding)", async () => {
    // Before this fix, step 0 re-checked ONLY `config.enabled`/`capabilitiesDisabled` on every
    // action — never `config.allowedLanes` — so a live `browser` session kept running to its full
    // budget even after the owner removed `browser` from `allowed_lanes`, even though `openSession`
    // already refuses a NEW session for that exact configuration. Mirrors the config/policy test
    // above, but narrows `allowedLanes` to empty instead of flipping `enabled`.
    const spyA: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: depsA, db: dbA } = deps({}, spyA);
    const sessionId = await openDefault(depsA); // opened with allowedLanes: ["browser"]

    const spyB: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: depsB } = deps(
      { config: { ...DEFAULT_NIMBUS_COMPUTER_USE_TOML, enabled: true, allowedLanes: [] } },
      spyB,
    );

    const out = await runAction({ sessionId, kind: "read" }, depsB);
    expect(out.outcome).toBe("terminated_policy");
    expect(spyA.closes).toBe(1); // the live session's OWN lane was torn down

    const row = dbA
      .query<{ action_json: string }, []>(
        `SELECT action_json FROM audit_log WHERE action_type='computer.action' ORDER BY id DESC LIMIT 1`,
      )
      .get();
    expect(row?.action_json).toContain("lane no longer allowed");

    // The session is gone: a further action against it finds nothing live.
    await expect(runAction({ sessionId, kind: "read" }, depsA)).rejects.toThrow();
  });

  test("an observing action inside the envelope does NOT prompt", async () => {
    const { deps: d, spy } = deps();
    const sessionId = await openDefault(d);
    const after = spy.approvals;
    await runAction({ sessionId, kind: "read" }, d);
    expect(spy.approvals).toBe(after);
  });

  test("every action appends exactly one audit row", async () => {
    const { deps: d, db } = deps();
    const sessionId = await openDefault(d);
    await runAction({ sessionId, kind: "read" }, d);
    const n = db
      .query<{ n: number }, []>(
        `SELECT COUNT(*) AS n FROM audit_log WHERE action_type='computer.action'`,
      )
      .get()?.n;
    expect(n).toBe(1);
  });

  test("no row ever pairs hitl_status='not_required' with classification='actuating' (fix round 2)", async () => {
    // The coordinator's original rule -- NEVER write not_required on a computer.action row --
    // was right for an actuating action and wrong for an observing one: HITL genuinely was not
    // required there, and asserting `approved` would claim a consent that never happened. The
    // dangerous reading ("this actuated without needing approval") is only dangerous as the PAIR
    // not_required + actuating -- assert on the pair directly, which is an alarm that can
    // actually fire, rather than a blanket ban that could not distinguish the two classes.
    const { deps: d, db } = deps();
    const sessionId = await openDefault(d);
    await runAction({ sessionId, kind: "read" }, d); // observing -> legitimately not_required
    await runAction({ sessionId, kind: "click", selector: "#s" }, d); // actuating -> approved
    const rows = db
      .query<{ hitl_status: string; action_json: string }, []>(
        `SELECT hitl_status, action_json FROM audit_log WHERE action_type='computer.action'`,
      )
      .all();
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      const payload = JSON.parse(r.action_json) as { classification: unknown };
      const dangerousPair =
        r.hitl_status === "not_required" && payload.classification === "actuating";
      expect(dangerousPair).toBe(false);
    }
    // Proves the alarm is not vacuous: the observing row DOES legitimately read not_required.
    const readRow = rows.find(
      (r) => (JSON.parse(r.action_json) as { kind: string }).kind === "read",
    );
    expect(readRow?.hitl_status).toBe("not_required");
    const clickRow = rows.find(
      (r) => (JSON.parse(r.action_json) as { kind: string }).kind === "click",
    );
    expect(clickRow?.hitl_status).toBe("approved");
  });
  describe("C-1: a lane throw after a budget slot was granted never loses the audit row", () => {
    test("observe() throwing during classification still appends exactly one row", async () => {
      const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
      const { deps: d, db } = deps({}, spy, { throwOnObserve: true });
      const sessionId = await openDefault(d);
      const out = await runAction({ sessionId, kind: "click", selector: "#submit" }, d);
      expect(out.outcome).toBe("refused_before_consent"); // fix round 2: pre-consent stage
      expect(spy.actuations).toBe(0);
      const n = db
        .query<{ n: number }, []>(
          `SELECT COUNT(*) AS n FROM audit_log WHERE action_type='computer.action'`,
        )
        .get()?.n;
      expect(n).toBe(1);
    });

    test("the pre-actuation domSnapshot() throwing still appends exactly one row", async () => {
      const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
      const { deps: d, db } = deps({}, spy, { throwOnDomSnapshot: true });
      const sessionId = await openDefault(d);
      const out = await runAction({ sessionId, kind: "read" }, d);
      expect(out.outcome).toBe("refused_before_consent"); // fix round 2: pre-consent stage
      const n = db
        .query<{ n: number }, []>(
          `SELECT COUNT(*) AS n FROM audit_log WHERE action_type='computer.action'`,
        )
        .get()?.n;
      expect(n).toBe(1);
    });

    test("performActuation() throwing still appends exactly one row", async () => {
      const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
      const { deps: d, db } = deps({}, spy, { throwOnPerformActuation: true });
      const sessionId = await openDefault(d);
      const out = await runAction({ sessionId, kind: "click", selector: "#submit" }, d);
      expect(out.outcome).toBe("failed_after_approval");
      const n = db
        .query<{ n: number }, []>(
          `SELECT COUNT(*) AS n FROM audit_log WHERE action_type='computer.action'`,
        )
        .get()?.n;
      expect(n).toBe(1);
    });

    test("a 'download' is refused out of envelope before consent: no lane can perform one", async () => {
      // It used to be prompted for, approved, and then fail in `performActuation` (recorded
      // `failed_after_approval`): the owner was asked to approve something nothing could do.
      // `performActuation` still throws for it (cu-actuate.test.ts) as a second line.
      const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
      const { deps: d, db } = deps({}, spy);
      const sessionId = await openDefault(d); // consumes one approval (the envelope itself)
      const approvalsBefore = spy.approvals;
      const out = await runAction({ sessionId, kind: "download" }, d);
      expect(out.outcome).toBe("refused_out_of_envelope");
      expect(spy.approvals).toBe(approvalsBefore); // no consent prompt for the action
      expect(spy.actuations).toBe(0);
      const row = db
        .query<{ hitl_status: string }, []>(
          `SELECT hitl_status FROM audit_log WHERE action_type='computer.action' ORDER BY id DESC LIMIT 1`,
        )
        .get();
      expect(row?.hitl_status).toBe("rejected");
    });

    test("the reviewer's headline scenario: a click actuates, then the POST domSnapshot() throws — still exactly one row", async () => {
      // "Execution context was destroyed, most likely because of a navigation" — the single most
      // common post-click driver failure. The click DID happen on the host (spy.actuations===1);
      // only the observation taken AFTER it failed.
      const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
      const { deps: d, db } = deps({}, spy, { throwOnDomSnapshotAfter: true });
      const sessionId = await openDefault(d);
      const out = await runAction({ sessionId, kind: "click", selector: "#submit" }, d);
      expect(out.outcome).toBe("failed_after_approval");
      expect(spy.actuations).toBe(1); // the click DID happen
      const n = db
        .query<{ n: number }, []>(
          `SELECT COUNT(*) AS n FROM audit_log WHERE action_type='computer.action'`,
        )
        .get()?.n;
      expect(n).toBe(1);
    });

    test("a failed_after_approval row is hitl_status='approved', never 'rejected' or 'not_required'", async () => {
      const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
      const { deps: d, db } = deps({}, spy, { throwOnPerformActuation: true });
      const sessionId = await openDefault(d);
      await runAction({ sessionId, kind: "click", selector: "#submit" }, d);
      const row = db
        .query<{ hitl_status: string }, []>(
          `SELECT hitl_status FROM audit_log WHERE action_type='computer.action' ORDER BY id DESC LIMIT 1`,
        )
        .get();
      expect(row?.hitl_status).toBe("approved");
    });
  });

  test("M-11: a capture that reads content and then fails to actuate still latches the taint (via cu_session.tainted_at)", async () => {
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: d, db } = deps({}, spy, { throwOnPerformActuation: true });
    const sessionId = await openDefault(d);
    await runAction({ sessionId, kind: "screenshot" }, d);
    const row = db
      .query<{ tainted_at: number | null }, [string]>(
        `SELECT tainted_at FROM cu_session WHERE id = ?`,
      )
      .get(sessionId);
    expect(row?.tainted_at).not.toBeNull();
  });
});

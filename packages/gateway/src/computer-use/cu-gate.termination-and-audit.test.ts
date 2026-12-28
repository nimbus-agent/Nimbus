import { describe, expect, test } from "bun:test";
import { DEFAULT_NIMBUS_COMPUTER_USE_TOML } from "../config/nimbus-toml.ts";
import { deps, openDefault, type Spy } from "./cu-gate.test-helpers.ts";
import { type CuGateDeps, openSession, runAction } from "./cu-gate.ts";

describe("fix round 2: NEW-1 through NEW-5 and the two disclosed gaps", () => {
  test("NEW-1: updateSessionState throwing does not take down the audit row", async () => {
    const { deps: d, db } = deps({ newId: () => "id-round3-new1" }); // unique id (fix round 3): leaving "id-1" broken would poison every LATER test's evictExistingSession call, since liveSessions is a shared module map
    const sessionId = await openDefault(d);
    // Simulate the class of production failure the reviewer named (SQLITE_BUSY, disk full, a
    // dropped table): the REPLAY-state sync throws, but the click already happened on the host.
    db.exec(`DROP TABLE cu_session`);
    const out = await runAction({ sessionId, kind: "read" }, d);
    expect(out.outcome).toBe("actuated"); // the read itself still succeeds
    const n = db
      .query<{ n: number }, []>(
        `SELECT COUNT(*) AS n FROM audit_log WHERE action_type='computer.action'`,
      )
      .get()?.n;
    expect(n).toBe(1);
  });

  test("NEW-2: a throwing consent broker is refused_before_consent, never failed_after_approval", async () => {
    let envelopeApproved = false;
    const { deps: d, db } = deps({
      requestApproval: async () => {
        if (!envelopeApproved) {
          envelopeApproved = true;
          return true;
        }
        throw new Error("broker exploded");
      },
    });
    const sessionId = await openDefault(d);
    const out = await runAction({ sessionId, kind: "click", selector: "#submit" }, d);
    expect(out.outcome).toBe("refused_before_consent");
    const row = db
      .query<{ hitl_status: string; action_json: string }, []>(
        `SELECT hitl_status, action_json FROM audit_log WHERE action_type='computer.action' ORDER BY id DESC LIMIT 1`,
      )
      .get();
    expect(row?.hitl_status).toBe("rejected");
    const payload = JSON.parse(row?.action_json ?? "{}") as { classification: unknown };
    expect(payload.classification).toBe("actuating"); // it WAS classified before the broker threw
  });

  test("NEW-4a: a collision-caused registration failure never deletes an UNRELATED session's live entry", async () => {
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: d } = deps({}, spy);
    // Reuse the SAME db + deterministic newId ("id-1") across two opens: the second
    // `insertSession` collides on the PRIMARY KEY, exercising the registration-failure catch —
    // the exact path NEW-4 found could cascade into an escaping throw.
    const first = await openSession(
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      d,
    );
    expect(first.status).toBe("open");
    let second: Awaited<ReturnType<typeof openSession>> | undefined;
    await expect(
      (async () => {
        second = await openSession(
          { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
          d,
        );
      })(),
    ).resolves.toBeUndefined();
    expect(second?.status).toBe("refused");
    // No stale liveSessions entry for the failed second open: a runAction against ITS id (which
    // never reached the caller, since openSession never returned it) is moot, but the important
    // property is that the FIRST session is unaffected and still live.
    if (first.status === "open") {
      const out = await runAction({ sessionId: first.sessionId, kind: "read" }, d);
      expect(out.outcome).toBe("actuated");
    }
  });

  test("NEW-4b: the 'opened' audit append failing AFTER registration succeeded still closes the lane and returns refused", async () => {
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: d, db } = deps({ newId: () => "id-round3-new4b" }, spy); // unique id (fix round 3)
    // `insertSession` only touches `cu_session`, so dropping `audit_log` lets registration
    // proceed all the way to `liveSessions.set` — the "opened" append is the FIRST attempt to
    // touch `audit_log` on this path and is what throws.
    db.exec(`DROP TABLE audit_log`);
    const out = await openSession(
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      d,
    );
    expect(out.status).toBe("refused"); // never throws past the declared return type (NEW-4)
    // fix round 4: finalizeSession's teardown (sync/close-lane/evict) now runs inside a
    // `finally` wrapped around the audit write, so a broken audit_log no longer also leaks the
    // lane — restored to round 2's original guarantee.
    expect(spy.closes).toBe(1);
  });

  test("NEW-5: a colliding session id ACROSS TWO DIFFERENT DATABASES still closes and evicts the previous lane", async () => {
    // fix round 3: neutering evictExistingSession to a no-op left ALL 158 tests green, because
    // the only reachable "collision" the OLD test exercised was a same-db PRIMARY KEY conflict —
    // which insertSession's own constraint catches before evictExistingSession's code ever runs.
    // Two DIFFERENT databases never share that constraint, so a colliding id across them is the
    // ONLY scenario that actually reaches evictExistingSession's body in production (newId()
    // returns a random UUID per session, so the two calls would have to come from different
    // CuGateDeps entirely — exactly what Task 11 building a fresh one per request looks like).
    const spyA: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: depsA, db: dbA } = deps({}, spyA); // db A
    const first = await openSession(
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      depsA,
    );
    expect(first.status).toBe("open");
    expect(spyA.closes).toBe(0);

    const spyB: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: depsB } = deps({}, spyB); // a DIFFERENT db, SAME deterministic newId ("id-1")
    const second = await openSession(
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      depsB,
    );
    // insertSession succeeds for BOTH — db A and db B never collide with each other — so this
    // reaches the SUCCESS path, calling evictExistingSession("id-1") before liveSessions.set.
    expect(second.status).toBe("open");

    // NEW-5's fix: the FIRST lane (depsA's) must have been closed and evicted before the second
    // was registered under the same key, or it leaks forever with no way to reach it again.
    expect(spyA.closes).toBe(1);
    expect(spyB.closes).toBe(0);

    // NB-3 (fix round 3): before this, evictExistingSession wrote NOTHING — the evicted
    // session's own cu_session row (in db A) reported closed_at IS NULL forever.
    if (first.status === "open") {
      const evictedRow = dbA
        .query<{ closed_at: number | null; close_reason: string | null }, [string]>(
          `SELECT closed_at, close_reason FROM cu_session WHERE id = ?`,
        )
        .get(first.sessionId);
      expect(evictedRow?.closed_at).not.toBeNull();
      expect(evictedRow?.close_reason).toBe("evicted");
    }

    // The SECOND session is the one now live under "id-1" — driving it succeeds.
    if (second.status === "open") {
      const out = await runAction({ sessionId: second.sessionId, kind: "read" }, depsB);
      expect(out.outcome).toBe("actuated");
    }
  });

  test("I-3.2 (round 2): a SUCCESSFUL action still writes to the session's OPEN-TIME db, not the caller's", async () => {
    const spyA: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: depsA, db: dbA } = deps({}, spyA);
    const sessionId = await openDefault(depsA);

    const spyB: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: depsB, db: dbB } = deps({}, spyB); // healthy, DIFFERENT deps/db entirely

    const out = await runAction({ sessionId, kind: "read" }, depsB);
    expect(out.outcome).toBe("actuated");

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
    expect(spyB.approvals).toBe(0); // depsB's requestApproval never touched (observing action)
  });
});

describe("fix round 3: the restructure — booleans over stage-inference, one terminal helper", () => {
  test("NB-1: an APPROVED actuating action whose dom_before throws is failed_after_approval/approved, never refused_before_consent", async () => {
    // The coordinator's own round-2 instruction traded this away: `dom_before` runs AFTER
    // consent, so an actuating click the owner genuinely approved, whose pre-actuation
    // domSnapshot() throws, must still record that TWO real approvals were already granted (the
    // envelope, and this action) — not pretend nothing was ever offered for approval.
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: d, db } = deps({}, spy, { throwOnDomSnapshot: true });
    const sessionId = await openDefault(d);
    const out = await runAction({ sessionId, kind: "click", selector: "#submit" }, d);
    expect(out.outcome).toBe("failed_after_approval");
    expect(spy.approvals).toBe(2); // the envelope AND this action's per-action consent
    expect(spy.actuations).toBe(0); // performActuation was never reached
    const row = db
      .query<{ hitl_status: string }, []>(
        `SELECT hitl_status FROM audit_log WHERE action_type='computer.action' ORDER BY id DESC LIMIT 1`,
      )
      .get();
    expect(row?.hitl_status).toBe("approved");
  });

  test("teardown always runs (policy branch): a broken audit_log still closes the lane and evicts the session", async () => {
    // Replaces the deleted "order sensitivity" test, which pinned the LEAK as an expectation
    // ("audit_log is broken, therefore actions_used stayed 0 — syncSessionRow never got the
    // chance to run"). Probed on the pre-fix-round-4 code: with audit_log unavailable, runAction
    // THREW, spy.closes stayed 0, the map entry survived, and every subsequent call re-entered
    // the same throwing branch — a live headless browser with a reachable CDP endpoint leaked
    // PERMANENTLY. This test pins the property that actually matters instead.
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: d, db } = deps({ newId: () => "id-round4-teardown-policy" }, spy);
    const sessionId = await openDefault(d);
    db.exec(`DROP TABLE audit_log`);
    const disabledDeps: CuGateDeps = { ...d, config: { ...d.config, enabled: false } };
    await expect(runAction({ sessionId, kind: "read" }, disabledDeps)).rejects.toThrow();
    expect(spy.closes).toBe(1);
    // The session is genuinely gone — a follow-up call finds nothing live, rather than
    // re-entering the same throwing branch against a leaked browser forever.
    let caught: unknown;
    try {
      await runAction({ sessionId, kind: "read" }, d);
    } catch (e) {
      caught = e;
    }
    expect((caught as { code?: string } | undefined)?.code).toBe("ERR_CU_NO_SESSION");
  });

  test("teardown always runs (budget branch): a broken audit_log still closes the lane and evicts the session", async () => {
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: d, db } = deps(
      {
        newId: () => "id-round4-teardown-budget",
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
    await runAction({ sessionId, kind: "read" }, d); // consumes the only slot
    db.exec(`DROP TABLE audit_log`);
    await expect(runAction({ sessionId, kind: "read" }, d)).rejects.toThrow(); // terminates: budget exhausted, audit write throws
    expect(spy.closes).toBe(1);
    let caught: unknown;
    try {
      await runAction({ sessionId, kind: "read" }, d);
    } catch (e) {
      caught = e;
    }
    expect((caught as { code?: string } | undefined)?.code).toBe("ERR_CU_NO_SESSION");
  });

  test("NB-4 (policy branch): cu_session unavailable still returns terminated_policy rather than throwing", async () => {
    const { deps: d, db } = deps({ newId: () => "id-round3-nb4-policy" });
    const sessionId = await openDefault(d);
    db.exec(`DROP TABLE cu_session`);
    // A tightened policy via a SEPARATE deps object (I-3.1), sharing the SAME (now broken) db —
    // exactly the shape Task 11 constructing a fresh CuGateDeps per request would produce.
    const disabledDeps: CuGateDeps = { ...d, config: { ...d.config, enabled: false } };
    const out = await runAction({ sessionId, kind: "read" }, disabledDeps);
    expect(out.outcome).toBe("terminated_policy");
  });

  test("NB-4 (budget branch): cu_session unavailable still returns terminated_budget rather than throwing", async () => {
    const { deps: d, db } = deps({
      newId: () => "id-round3-nb4-budget",
      config: {
        ...DEFAULT_NIMBUS_COMPUTER_USE_TOML,
        enabled: true,
        allowedLanes: ["browser"],
        maxActions: 1,
      },
    });
    const sessionId = await openDefault(d);
    await runAction({ sessionId, kind: "read" }, d); // consumes the only slot
    db.exec(`DROP TABLE cu_session`);
    const out = await runAction({ sessionId, kind: "read" }, d); // terminates: budget exhausted
    expect(out.outcome).toBe("terminated_budget");
  });
  test("item 4: rowInserted (not registeredInMap) gates syncRow — our own inserted row gets closed_at even when evictExistingSession throws", async () => {
    // Leave a session LIVE and break ITS OWN db's audit_log, so evicting it later throws.
    const spyLeftover: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: leftoverDeps, db: leftoverDb } = deps(
      { newId: () => "id-round4-item4" },
      spyLeftover,
    );
    const leftover = await openSession(
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      leftoverDeps,
    );
    expect(leftover.status).toBe("open");
    leftoverDb.exec(`DROP TABLE audit_log`); // breaks the leftover's OWN eviction path

    // A SECOND open with the SAME id but a DIFFERENT, HEALTHY db: insertSession succeeds (no PK
    // collision — separate databases), but evictExistingSession then throws trying to evict the
    // LEFTOVER (its audit_log is gone), BEFORE liveSessions.set for THIS attempt ever runs. So
    // rowInserted is true (insertSession succeeded against dbB) while registeredInMap stays
    // false (liveSessions.set was never reached) — exactly the split item 4 introduces.
    const spyB: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const { deps: depsB, db: dbB } = deps({ newId: () => "id-round4-item4" }, spyB);
    const second = await openSession(
      { lane: "browser", navigateOrigins: ["https://example.com"], scriptOrigins: [] },
      depsB,
    );
    expect(second.status).toBe("refused"); // never throws past the declared return type

    // Before this fix, syncRow was gated on registeredInMap — false here — so this row's
    // closed_at would have stayed NULL forever despite the row genuinely existing.
    const row = dbB
      .query<{ closed_at: number | null }, [string]>(
        `SELECT closed_at FROM cu_session WHERE id = ?`,
      )
      .get("id-round4-item4");
    expect(row?.closed_at).not.toBeNull();
  });
});

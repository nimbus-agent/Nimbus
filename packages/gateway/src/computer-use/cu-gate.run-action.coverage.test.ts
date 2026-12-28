import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { CuActionApprovalInput } from "./cu-consent-broker.ts";
import { type CuGateDeps, closeSession, openSession, runAction } from "./cu-gate.ts";
import {
  type ApprovalInput,
  type AuditRow,
  auditRows,
  expectNoLiveSession,
  type Harness,
  ORIGIN,
  PLAIN_OBJECT_THROW,
  SUBMIT_BUTTON,
  sessionRow,
  setupCuGateCoverageTests,
} from "./testing/cu-gate.coverage.test-helpers.ts";

const { openedSessions, harness } = setupCuGateCoverageTests();

async function openBrowser(h: Harness): Promise<string> {
  const r = await openSession(
    { lane: "browser", navigateOrigins: [ORIGIN], scriptOrigins: [] },
    h.deps,
  );
  if (r.status !== "open") throw new Error(`expected an open session, got ${JSON.stringify(r)}`);
  openedSessions.push({ id: r.sessionId, deps: h.deps });
  return r.sessionId;
}

async function openTerminal(h: Harness): Promise<string> {
  const r = await openSession({ lane: "terminal", cwd: "/work" }, h.deps);
  if (r.status !== "open") throw new Error(`expected an open session, got ${JSON.stringify(r)}`);
  openedSessions.push({ id: r.sessionId, deps: h.deps });
  return r.sessionId;
}

function lastActionRow(db: Database): AuditRow {
  const rows = auditRows(db, "computer.action");
  const last = rows.at(-1);
  if (last === undefined) throw new Error("no computer.action audit row was written");
  return last;
}

function actionPrompts(prompts: readonly ApprovalInput[]): CuActionApprovalInput[] {
  return prompts.filter((p): p is CuActionApprovalInput => p.promptKind === "action");
}

/** A promise plus the function that settles it, so a test can hold an `await` open on purpose. */
function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (v: T) => void } {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Lets every already-queued microtask and timer callback run once. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Bun.sleep(0);
}

describe("runAction — a session that ended while an action waited its turn", () => {
  test("the owner closing it: the queued action records the close reason verbatim", async () => {
    const gate = deferred<boolean>();
    const h = harness({
      approve: (input) => (input.promptKind === "action" ? gate.promise : true),
    });
    const sessionId = await openBrowser(h);

    const first = runAction({ sessionId, kind: "click", selector: "#pay" }, h.deps);
    await settle(); // `first` is now parked on the owner's per-action prompt
    const second = runAction({ sessionId, kind: "read" }, h.deps); // queued behind `first`
    await settle();
    expect(await closeSession(sessionId, h.deps)).toEqual({ status: "closed" });
    gate.resolve(true);

    expect((await first).outcome).toBe("terminated_target_lost");
    // `owner` is not a CuOutcome, so the typed outcome falls back to the conservative tag while the
    // REAL reason is kept verbatim beside it.
    expect((await second).outcome).toBe("terminated_budget");
    const row = lastActionRow(h.db);
    expect(row.payload["kind"]).toBe("read");
    expect(row.payload["terminationReason"]).toBe("owner");
    expect(row.payload["seq"]).toBeNull();
    expect(row.payload["classification"]).toBeNull();
    expect(row.hitl_status).toBe("rejected");
    // Nothing reached the host for either action, and the original close reason was kept.
    expect(h.calls.filter((c) => c.startsWith("click") || c === "readText")).toEqual([]);
    expect(sessionRow(h.db, sessionId)?.close_reason).toBe("owner");
  });

  test("a lost target: the queued action records THAT outcome, not the fallback", async () => {
    const gate = deferred<boolean>();
    let alive = true;
    const h = harness({
      browser: { isAlive: () => alive },
      approve: (input) => (input.promptKind === "action" ? gate.promise : true),
    });
    const sessionId = await openBrowser(h);

    const first = runAction({ sessionId, kind: "click", selector: "#pay" }, h.deps);
    await settle();
    const second = runAction({ sessionId, kind: "read" }, h.deps);
    await settle();
    alive = false; // the browser dies while the owner reads the prompt
    gate.resolve(true);

    expect((await first).outcome).toBe("terminated_target_lost");
    expect((await second).outcome).toBe("terminated_target_lost");
    const row = lastActionRow(h.db);
    expect(row.payload["kind"]).toBe("read");
    expect(row.payload["outcome"]).toBe("terminated_target_lost");
    expect(row.payload["terminationReason"]).toBe("terminated_target_lost");
    expect(h.calls).not.toContain("readText");
  });
});

describe("runAction — the live policy re-check names which source stopped it", () => {
  test("an org policy tightened mid-session reads 'disabled by org policy'", async () => {
    const h = harness();
    const sessionId = await openBrowser(h);
    const tightened: CuGateDeps = {
      ...h.deps,
      enforced: { capabilitiesDisabled: new Set(["computer_use"]) },
    };
    const out = await runAction({ sessionId, kind: "read" }, tightened);
    expect(out.outcome).toBe("terminated_policy");
    const row = lastActionRow(h.db);
    expect(row.payload["terminationReason"]).toBe("disabled by org policy");
    expect(row.payload["observedTarget"]).toBe("session terminated: disabled by org policy");
    expect(h.calls).toEqual(["close"]);
    await expectNoLiveSession(sessionId, h.deps);
  });
});

describe("runAction — browser arm", () => {
  test("a typed control with no accessible name is described by its type", async () => {
    const h = harness({
      browser: {
        node: { ...SUBMIT_BUTTON, tagName: "INPUT", type: "submit", accessibleName: null },
      },
    });
    const sessionId = await openBrowser(h);
    const out = await runAction({ sessionId, kind: "click", selector: "#go" }, h.deps);
    expect(out.outcome).toBe("actuated");
    expect(actionPrompts(h.prompts)[0]?.observedTarget).toBe("click input type=submit");
    expect(lastActionRow(h.db).payload["observedTarget"]).toBe("click input type=submit");
  });

  test("a navigation from a page with no origin is described with '?' and needs the owner", async () => {
    const h = harness({ browser: { currentOrigin: null } });
    const sessionId = await openBrowser(h);
    const out = await runAction({ sessionId, kind: "navigate", url: `${ORIGIN}/next` }, h.deps);
    expect(out.outcome).toBe("actuated");
    const [prompt] = actionPrompts(h.prompts);
    expect(prompt?.observedTarget).toBe(`navigate ? -> ${ORIGIN}`);
    expect(prompt?.classification).toBe("actuating");
    expect(h.calls).toContain(`navigate:${ORIGIN}/next`);
  });

  test("a lane that dies while being observed terminates before classification", async () => {
    let alive = true;
    const h = harness({
      browser: {
        isAlive: () => alive,
        onObserve: () => {
          alive = false;
        },
      },
    });
    const sessionId = await openBrowser(h);
    const out = await runAction({ sessionId, kind: "click", selector: "#go" }, h.deps);
    expect(out).toEqual({ outcome: "terminated_target_lost" });
    expect(actionPrompts(h.prompts)).toHaveLength(0);
    expect(h.calls).toEqual(["observe:#go", "close"]);
    const row = lastActionRow(h.db);
    expect(row.payload["observedTarget"]).toBe("click: target was lost while observing it");
    expect(row.payload["classification"]).toBeNull();
    // Never classified, so no replay body was invented for it.
    const replay = h.db
      .query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM cu_action WHERE session_id = ?")
      .get(sessionId);
    expect(replay?.n).toBe(0);
    await expectNoLiveSession(sessionId, h.deps);
  });

  test("a lane that dies during the pre-actuation snapshot actuates nothing, but stays tainted", async () => {
    let alive = true;
    const h = harness({
      browser: {
        isAlive: () => alive,
        onDomSnapshot: (call) => {
          if (call === 1) alive = false;
        },
      },
    });
    const sessionId = await openBrowser(h);
    const out = await runAction({ sessionId, kind: "read" }, h.deps);
    expect(out).toEqual({ outcome: "terminated_target_lost" });
    expect(h.calls).toEqual(["domSnapshot:1", "close"]); // readText never ran
    const replay = h.db
      .query<{ outcome: string; classification: string; dom_before: string | null }, [string]>(
        "SELECT outcome, classification, dom_before FROM cu_action WHERE session_id = ?",
      )
      .get(sessionId);
    expect(replay?.outcome).toBe("terminated_target_lost");
    expect(replay?.classification).toBe("observing");
    expect(replay?.dom_before).toBe("<html></html>");
    const sess = sessionRow(h.db, sessionId);
    expect(sess?.tainted_at).toBe(1000);
    expect(sess?.close_reason).toBe("terminated_target_lost");
  });

  test("an actuation that throws a non-Error is failed_after_approval, and the session lives on", async () => {
    const h = harness({ browser: { clickThrows: PLAIN_OBJECT_THROW } });
    const sessionId = await openBrowser(h);
    const out = await runAction({ sessionId, kind: "click", selector: "#go" }, h.deps);
    expect(out).toEqual({
      outcome: "failed_after_approval",
      result: "driver threw a plain object",
    });
    expect(lastActionRow(h.db).hitl_status).toBe("approved");
    // The browser is still alive, so this was a failed click, not a lost target.
    expect((await runAction({ sessionId, kind: "read" }, h.deps)).outcome).toBe("actuated");
    expect(h.calls).not.toContain("close");
  });

  test("an observation that throws a non-Error is refused_before_consent with its text", async () => {
    const h = harness({ browser: { observeThrows: PLAIN_OBJECT_THROW } });
    const sessionId = await openBrowser(h);
    const out = await runAction({ sessionId, kind: "click", selector: "#go" }, h.deps);
    expect(out).toEqual({
      outcome: "refused_before_consent",
      result: "driver threw a plain object",
    });
    expect(actionPrompts(h.prompts)).toHaveLength(0);
    expect(lastActionRow(h.db).hitl_status).toBe("rejected");
  });
});

describe("runAction — terminal arm", () => {
  test("a write carrying no text is an empty append: buffered, never written, never prompted", async () => {
    const h = harness();
    const sessionId = await openTerminal(h);
    expect(await runAction({ sessionId, kind: "terminal_write" }, h.deps)).toEqual({
      outcome: "buffered",
      result: "",
    });
    await runAction({ sessionId, kind: "terminal_write", text: "ls" }, h.deps);
    // An empty append leaves what was composed exactly as it was.
    expect(await runAction({ sessionId, kind: "terminal_write" }, h.deps)).toEqual({
      outcome: "buffered",
      result: "ls",
    });
    expect(h.terminal.writes).toEqual([]);
    expect(actionPrompts(h.prompts)).toHaveLength(0);
  });

  test("a shell that dies between consent and the write terminates the session and writes nothing", async () => {
    // The gate probes liveness right after the owner answers and again immediately before the
    // write; this shell survives the first probe and is gone by the second.
    let probes = 0;
    const h = harness({
      terminal: {
        isAlive: () => {
          probes += 1;
          return probes <= 1;
        },
      },
    });
    const sessionId = await openTerminal(h);
    const out = await runAction(
      { sessionId, kind: "terminal_write", text: "rm -rf build\n" },
      h.deps,
    );
    expect(out).toEqual({ outcome: "terminated_target_lost" });
    expect(probes).toBe(2);
    expect(actionPrompts(h.prompts)).toHaveLength(1); // the owner WAS asked, and said yes
    expect(h.terminal.writes).toEqual([]);
    expect(h.calls).toEqual(["close"]);
    const row = lastActionRow(h.db);
    expect(row.payload["observedTarget"]).toBe("rm -rf build");
    expect(row.payload["classification"]).toBe("actuating");
    expect(row.hitl_status).toBe("rejected");
    const sess = sessionRow(h.db, sessionId);
    expect(sess?.tainted_at).toBe(1000);
    expect(sess?.close_reason).toBe("terminated_target_lost");
    await expectNoLiveSession(sessionId, h.deps);
  });

  test("a write that fails on a live shell is failed_after_approval and the session stays live", async () => {
    const h = harness({
      terminal: { onWrite: (call) => (call === 1 ? new Error("broken pipe") : undefined) },
    });
    const sessionId = await openTerminal(h);
    const out = await runAction({ sessionId, kind: "terminal_write", text: "ls\n" }, h.deps);
    expect(out).toEqual({ outcome: "failed_after_approval", result: "broken pipe" });
    expect(lastActionRow(h.db).hitl_status).toBe("approved");
    // The shell is still alive, so this was a failed write, not a lost target.
    const again = await runAction({ sessionId, kind: "terminal_write", text: "pwd\n" }, h.deps);
    expect(again).toEqual({ outcome: "actuated", result: "out:pwd" });
    expect(h.calls).toEqual(["write:ls", "write:pwd"]);
  });

  test("a write that fails because the shell died terminates the session", async () => {
    let alive = true;
    const h = harness({
      terminal: {
        isAlive: () => alive,
        onWrite: () => {
          alive = false;
          return PLAIN_OBJECT_THROW;
        },
      },
    });
    const sessionId = await openTerminal(h);
    const out = await runAction({ sessionId, kind: "terminal_write", text: "make\n" }, h.deps);
    expect(out).toEqual({
      outcome: "failed_after_approval",
      result: "driver threw a plain object",
    });
    expect(h.calls).toEqual(["write:make", "close"]);
    expect(sessionRow(h.db, sessionId)?.close_reason).toBe("terminated_target_lost");
    await expectNoLiveSession(sessionId, h.deps);
  });
});

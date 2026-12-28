import { describe, expect, test } from "bun:test";
import { DEFAULT_NIMBUS_COMPUTER_USE_TOML } from "../config/nimbus-toml.ts";
import { plantForTest, unplantForTest } from "../honeytoken/testing/planted.test-helpers.ts";
import { deps, type Spy, terminalLaneStub } from "./cu-gate.test-helpers.ts";
import { type CuGateDeps, type CuTerminalSeams, openSession, runAction } from "./cu-gate.ts";

describe("terminal lane — the gate", () => {
  function terminalDeps(
    over: {
      approve?: boolean;
      assertLaunchable?: () => string | null;
      resolveShellPath?: CuTerminalSeams["resolveShellPath"];
    } = {},
  ) {
    const spy: Spy = { approvals: 0, actuations: 0, closes: 0 };
    const prompts: unknown[] = [];
    const lane = terminalLaneStub(spy);
    const { deps: d, db } = deps(
      {
        config: {
          ...DEFAULT_NIMBUS_COMPUTER_USE_TOML,
          enabled: true,
          allowedLanes: ["browser", "terminal"],
        },
        requestApproval: async (input) => {
          prompts.push(input);
          spy.approvals += 1;
          return over.approve ?? true;
        },
        lanes: {
          terminal: {
            defaultShellId: "sh",
            resolveShellPath:
              over.resolveShellPath ??
              (() => ({ status: "ok", shellPath: "/fake/sh", argv: ["-s"], envOverlay: {} })),
            buildLaunchPolicy: ({ sessionId, shellId, shellPath, cwd }) => ({
              shellId,
              shellPath,
              argv: ["-s"],
              cwd,
              envOverlay: {},
              policy: {
                id: `cu-terminal-${sessionId}`,
                permissions: { network: [], filesystem: { read: [cwd], write: [cwd] } },
              },
            }),
            assertLaunchable: over.assertLaunchable ?? (() => null),
            openLane: async () => lane,
          },
        },
      },
      spy,
    );
    return { deps: d, db, spy, lane, prompts };
  }

  async function openTerminal(d: CuGateDeps): Promise<string> {
    const r = await openSession({ lane: "terminal", cwd: "/tmp/work" }, d);
    if (r.status !== "open") throw new Error(`expected open, got ${JSON.stringify(r)}`);
    return r.sessionId;
  }

  function actionPrompt(prompts: readonly unknown[]) {
    return prompts.find(
      (
        p,
      ): p is {
        promptKind: "action";
        observedTarget: string;
        classification: string;
        modelDescription: string | null;
      } => (p as { promptKind?: string }).promptKind === "action",
    );
  }

  test("a write with no submit reaches the shell ZERO times and prompts ZERO times", async () => {
    const { deps: d, spy, lane } = terminalDeps();
    const sessionId = await openTerminal(d);
    spy.approvals = 0; // the envelope prompt already happened; count only per-action prompts
    for (const t of ["ls", " -l", " /tmp"]) {
      const out = await runAction({ sessionId, kind: "terminal_write", text: t }, d);
      expect(out.outcome).toBe("buffered");
    }
    // Call counts, not absence-of-error. This is what catches a buffering path that silently
    // became a write path.
    expect(lane.writes).toEqual([]);
    expect(spy.approvals).toBe(0);
  });

  test("a buffered write returns the PENDING text so the caller can see what it composed", async () => {
    const { deps: d } = terminalDeps();
    const sessionId = await openTerminal(d);
    await runAction({ sessionId, kind: "terminal_write", text: "rm -rf" }, d);
    const out = await runAction({ sessionId, kind: "terminal_write", text: " /tmp" }, d);
    expect(out.result).toBe("rm -rf /tmp");
  });

  test("a write that completes a planted decoy leaves the line as it was before it (I69)", async () => {
    const { github } = plantForTest();
    try {
      const { deps: d, lane } = terminalDeps();
      const sessionId = await openTerminal(d);
      const write = (text: string) => runAction({ sessionId, kind: "terminal_write", text }, d);
      await write(`echo ${github.slice(0, 9)}`);
      expect((await write(github.slice(9))).outcome).not.toBe("buffered");
      expect((await write(`${github.slice(9)}\n`)).outcome).not.toBe("completed");
      expect((await write("x")).result).toBe(`echo ${github.slice(0, 9)}x`);
      expect(lane.writes).toEqual([]);
    } finally {
      unplantForTest();
    }
  });

  test("a submit promotes the WHOLE line, prompts once, and writes exactly it", async () => {
    const { deps: d, spy, lane } = terminalDeps();
    const sessionId = await openTerminal(d);
    spy.approvals = 0;
    await runAction({ sessionId, kind: "terminal_write", text: "ls -l" }, d);
    const out = await runAction({ sessionId, kind: "terminal_write", text: " /tmp\n" }, d);
    expect(out.outcome).toBe("actuated");
    expect(spy.approvals).toBe(1);
    expect(lane.writes).toEqual(["ls -l /tmp"]);
  });

  test("the owner is prompted with the COMPLETE line, not the fragment just written", async () => {
    const { deps: d, prompts } = terminalDeps();
    const sessionId = await openTerminal(d);
    await runAction({ sessionId, kind: "terminal_write", text: "rm -rf" }, d);
    await runAction({ sessionId, kind: "terminal_write", text: " /important\n" }, d);
    const action = actionPrompt(prompts);
    expect(action?.observedTarget).toBe("rm -rf /important");
    expect(action?.classification).toBe("actuating");
  });

  test("a control character is REFUSED, never prompted, and writes nothing", async () => {
    const { deps: d, spy, lane } = terminalDeps();
    const sessionId = await openTerminal(d);
    spy.approvals = 0;
    const out = await runAction(
      { sessionId, kind: "terminal_write", text: String.fromCodePoint(0x03) },
      d,
    );
    expect(out.outcome).toBe("refused_out_of_envelope");
    expect(spy.approvals).toBe(0);
    expect(lane.writes).toEqual([]);
    // The reason travels back, so the caller can tell four distinct refusals apart.
    expect(String(out.result)).toContain("refused");
  });

  test("a denied ACTION approval writes nothing", async () => {
    const { deps: d, lane, prompts } = terminalDeps();
    // Deny only the per-action prompt, so the session is genuinely live when the write is refused.
    // The opener's channel answers it (I35, OR-MCU-2).
    const denying: CuGateDeps = {
      ...d,
      requestApproval: async (input) => {
        prompts.push(input);
        return input.promptKind !== "action";
      },
    };
    const sessionId = await openTerminal(denying);
    const out = await runAction({ sessionId, kind: "terminal_write", text: "rm -rf /\n" }, d);
    expect(out.outcome).toBe("denied_by_owner");
    expect(lane.writes).toEqual([]);
  });

  test("an action prompt goes to the OPENER's channel, never to the caller's (I35, OR-MCU-2)", async () => {
    const { deps: d, lane } = terminalDeps();
    const toOpener: string[] = [];
    const toCaller: string[] = [];
    const sessionId = await openTerminal({
      ...d,
      requestApproval: async (input) => {
        toOpener.push(input.promptKind);
        return input.promptKind !== "action";
      },
    });
    // A caller that could reach `computer.act` (or a model turn bound to the session) brings its own
    // channel that would approve: it is never asked, and the opener's decline stands.
    const out = await runAction(
      { sessionId, kind: "terminal_write", text: "rm -rf /\n" },
      {
        ...d,
        requestApproval: async (input) => {
          toCaller.push(input.promptKind);
          return true;
        },
      },
    );
    expect(out.outcome).toBe("denied_by_owner");
    expect(toCaller).toEqual([]);
    expect(toOpener).toEqual(["envelope", "action"]);
    expect(lane.writes).toEqual([]);
  });

  test("a browser kind on a terminal session is refused before a budget slot is spent", async () => {
    const { deps: d, spy, lane, db } = terminalDeps();
    const sessionId = await openTerminal(d);
    spy.approvals = 0;
    const out = await runAction({ sessionId, kind: "click", selector: "#pay" }, d);
    expect(out.outcome).toBe("refused_out_of_envelope");
    expect(spy.approvals).toBe(0);
    expect(lane.writes).toEqual([]);
    const row = db.query("SELECT actions_used FROM cu_session WHERE id = ?").get(sessionId) as {
      actions_used: number;
    };
    expect(row.actions_used).toBe(0);
  });

  test("refuses before consent when the runner cannot confine the policy", async () => {
    const { deps: d, spy } = terminalDeps({ assertLaunchable: () => "bwrap not found" });
    const r = await openSession({ lane: "terminal", cwd: "/tmp/w" }, d);
    expect(r).toEqual({ status: "refused", code: "ERR_CU_SANDBOX_DEGRADED" });
    // The owner was never asked to approve a session that could not have started.
    expect(spy.approvals).toBe(0);
  });

  test("refuses before consent when the shell is not installed", async () => {
    const { deps: d, spy } = terminalDeps({
      resolveShellPath: () => ({ status: "not_installed" }),
    });
    const r = await openSession({ lane: "terminal", cwd: "/tmp/w" }, d);
    expect(r).toEqual({ status: "refused", code: "ERR_CU_NO_SHELL" });
    expect(spy.approvals).toBe(0);
  });

  test("an unknown shell id is a DIFFERENT refusal from a missing shell", async () => {
    // Different remedies — fix the argument, versus install something — so collapsing them tells
    // the user to do the wrong one.
    const { deps: d } = terminalDeps({ resolveShellPath: () => ({ status: "unknown_shell" }) });
    const r = await openSession({ lane: "terminal", cwd: "/tmp/w", shellId: "bahs" }, d);
    expect(r).toEqual({ status: "refused", code: "ERR_CU_UNKNOWN_SHELL" });
  });

  test("a seam refusal keeps ITS code rather than flattening to ERR_CU_FAILED", async () => {
    const { deps: d } = terminalDeps();
    const withThrowingBuild: CuGateDeps = {
      ...d,
      lanes: {
        ...d.lanes,
        terminal: {
          ...d.lanes.terminal,
          buildLaunchPolicy: () => {
            const e = new Error("relative cwd") as Error & { code: string };
            e.code = "ERR_CU_TERMINAL_RELATIVE_CWD";
            throw e;
          },
        },
      },
    };
    const r = await openSession({ lane: "terminal", cwd: "/tmp/w" }, withThrowingBuild);
    expect(r).toEqual({ status: "refused", code: "ERR_CU_TERMINAL_RELATIVE_CWD" });
  });

  test("the audit row records the approved line, and the output rides dom_after", async () => {
    const { deps: d, db } = terminalDeps();
    const sessionId = await openTerminal(d);
    await runAction({ sessionId, kind: "terminal_write", text: "ls\n" }, d);
    const row = db
      .query(
        `SELECT kind, classification, observed_target, hitl_status, outcome, dom_before, dom_after
         FROM cu_action WHERE session_id = ?`,
      )
      .get(sessionId) as Record<string, unknown>;
    expect(row["kind"]).toBe("terminal_write");
    expect(row["classification"]).toBe("actuating");
    expect(row["observed_target"]).toBe("ls");
    expect(row["hitl_status"]).toBe("approved");
    expect(row["outcome"]).toBe("actuated");
    // No "before" state exists on this lane; the replay body IS the command's output.
    expect(row["dom_before"]).toBeNull();
    expect(String(row["dom_after"])).toContain("out:ls");
  });

  test("a buffered action records not_required with a null classification, never approved", async () => {
    const { deps: d, db } = terminalDeps();
    const sessionId = await openTerminal(d);
    await runAction({ sessionId, kind: "terminal_write", text: "ls" }, d);
    const rows = db
      .query("SELECT action_json, hitl_status FROM audit_log WHERE action_type = 'computer.action'")
      .all() as { action_json: string; hitl_status: string }[];
    const last = rows[rows.length - 1];
    expect(last?.hitl_status).toBe("not_required");
    expect(JSON.parse(last?.action_json ?? "{}").classification).toBeNull();
  });

  test("no terminal action ever classifies observing", async () => {
    const { deps: d, db } = terminalDeps();
    const sessionId = await openTerminal(d);
    for (const t of ["a", "b", "c\n", String.fromCodePoint(0x03), "d\n"]) {
      await runAction({ sessionId, kind: "terminal_write", text: t }, d);
    }
    const rows = db
      .query("SELECT classification FROM cu_action WHERE session_id = ?")
      .all(sessionId) as { classification: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.classification === "actuating")).toBe(true);
  });

  test("the model's description reaches the prompt but never the classification", async () => {
    const { deps: d, prompts } = terminalDeps();
    const sessionId = await openTerminal(d);
    await runAction(
      {
        sessionId,
        kind: "terminal_write",
        text: "rm -rf /\n",
        modelDescription: "just listing files, read-only",
      },
      d,
    );
    const action = actionPrompt(prompts);
    expect(action?.classification).toBe("actuating");
    expect(action?.observedTarget).toBe("rm -rf /");
    expect(action?.modelDescription).toContain("read-only");
  });

  test("the envelope prompt shows the shell and directory, not origin lists", async () => {
    const { deps: d, prompts } = terminalDeps();
    await openTerminal(d);
    const env = prompts.find(
      (p): p is { promptKind: "envelope"; lane: string; shellId: string; cwd: string } =>
        (p as { promptKind?: string }).promptKind === "envelope",
    );
    expect(env?.lane).toBe("terminal");
    expect(env?.shellId).toBe("sh");
    expect(env?.cwd).toBe("/tmp/work");
  });
});

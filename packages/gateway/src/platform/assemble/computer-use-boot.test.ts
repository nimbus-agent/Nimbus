// What the gateway's start hands computer use (I35): one approval channel per connection, the live policy, the
// browser's own profile, and a binding for the model that cannot open anything.
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type CuActionApprovalInput,
  type CuEnvelopeApprovalInput,
  cuActionConsent,
  cuEnvelopeConsent,
} from "../../computer-use/cu-consent-broker.ts";
import { deps as gateDeps, openDefault } from "../../computer-use/cu-gate.test-helpers.ts";
import { closeSession } from "../../computer-use/cu-gate.ts";
import { DEFAULT_SHELL_ID, resolveShellById } from "../../computer-use/cu-lanes/terminal-shells.ts";
import { insertSession } from "../../computer-use/cu-store.ts";
import { bootComputerUse } from "./computer-use-boot.ts";
import { setupBootModuleTests } from "./testing/boot-modules.test-helpers.ts";

const fixture = setupBootModuleTests();

afterEach(() => {
  // Both brokers live as long as the process: no open prompt and no send may reach the next test.
  for (const broker of [cuEnvelopeConsent, cuActionConsent]) {
    broker.clear();
    broker.setUnicast(() => false);
  }
});

const ENVELOPE: CuEnvelopeApprovalInput = {
  promptKind: "envelope",
  lane: "browser",
  sessionId: "s1",
  navigateOrigins: ["https://example.com"],
  scriptOrigins: [],
  maxActions: 5,
  maxWallClockMs: 60_000,
};

const ACTION: CuActionApprovalInput = {
  promptKind: "action",
  sessionId: "s1",
  seq: 1,
  kind: "click",
  observedTarget: "button Submit",
  classification: "actuating",
  why: "a submit control",
  actionsUsed: 0,
  maxActions: 5,
  modelDescription: null,
};

function boot() {
  const ipcOpts: Parameters<typeof bootComputerUse>[0]["ipcOpts"] = {};
  const out = bootComputerUse({
    db: fixture.db,
    paths: fixture.paths,
    policyGate: fixture.policyGate,
    sandboxRunner: fixture.sandboxRunner,
    syncLogger: fixture.logger,
    ipcOpts,
    sidecarStops: fixture.stops,
  });
  const ctx = ipcOpts.computerRpcCtx;
  if (ctx === undefined) throw new Error("the start set no computer-use context");
  return { out, ctx };
}

describe("the deps of a connection's session", () => {
  test("the browser gets a profile of its own under the configuration folder, unless the owner names one", () => {
    expect(boot().ctx.gateDepsFor("c1").config.browserProfileDir).toBe(
      join(fixture.paths.configDir, "computer-use", "profile"),
    );
    fixture.writeToml('[computer_use]\nbrowser_profile_dir = "/srv/nimbus/profile"\n');
    expect(boot().ctx.gateDepsFor("c1").config.browserProfileDir).toBe("/srv/nimbus/profile");
  });

  test("a policy that changes after the start is the one the next check reads", () => {
    const deps = boot().ctx.gateDepsFor("c1");
    expect(deps.enforced.capabilitiesDisabled.has("computer_use")).toBe(false);
    fixture.policy.disabled.add("computer_use");
    expect(deps.enforced.capabilitiesDisabled.has("computer_use")).toBe(true);
  });

  test("a shell that is unknown, or not on this computer, is an answer and not an error", () => {
    const { resolveShellPath } = boot().ctx.gateDepsFor("c1").lanes.terminal;
    expect(resolveShellPath("no-such-shell")).toEqual({ status: "unknown_shell" });
    expect(resolveShellPath(DEFAULT_SHELL_ID === "cmd" ? "sh" : "cmd")).toEqual({
      status: "not_installed",
    });
    const shell = resolveShellById(DEFAULT_SHELL_ID);
    expect(resolveShellPath(DEFAULT_SHELL_ID)).toEqual({
      status: "ok",
      shellPath: shell.detect() as string,
      argv: shell.argv(),
      envOverlay: shell.envOverlay(),
    });
  });

  test("every session gets an id and a time of its own", () => {
    const deps = boot().ctx.gateDepsFor("c1");
    expect(deps.newId()).not.toBe(deps.newId());
    expect(Math.abs(deps.now() - Date.now())).toBeLessThan(5_000);
  });
});

describe("the approval prompts (OR-MCU-2)", () => {
  function bound() {
    const { out, ctx } = boot();
    const sent: Array<{ to: string; method: string; requestId: string }> = [];
    out.bindIpc({
      notify: (to, method, params) => {
        sent.push({ to, method, requestId: String(params["requestId"]) });
        return true;
      },
    });
    return { out, ctx, sent };
  }

  test("each kind goes through its own broker, to the connection that asked and to no other", async () => {
    const { ctx, sent } = bound();
    const envelope = ctx.gateDepsFor("conn-1").requestApproval(ENVELOPE);
    const action = ctx.gateDepsFor("conn-2").requestApproval(ACTION);
    expect(sent.map(({ to, method }) => [to, method])).toEqual([
      ["conn-1", "computer.envelopeRequest"],
      ["conn-2", "computer.actionRequest"],
    ]);
    const human = { clientId: "conn-1", answerSource: "human" };
    expect(cuEnvelopeConsent.respondFrom(sent[0]?.requestId ?? "", true, human)).toBe(true);
    expect(await envelope).toBe("approved");
    // conn-1 cannot answer what conn-2 was asked.
    expect(cuActionConsent.respondFrom(sent[1]?.requestId ?? "", true, human)).toBe(false);
    cuActionConsent.respondFrom(sent[1]?.requestId ?? "", false, { ...human, clientId: "conn-2" });
    expect(await action).toBe("denied");
  });

  test("a connection that goes away leaves its own prompts unanswered; another's stays open", async () => {
    const { out, ctx } = bound();
    const envelope = ctx.gateDepsFor("conn-1").requestApproval(ENVELOPE);
    const action = ctx.gateDepsFor("conn-2").requestApproval(ACTION);
    out.onClientDisconnected("conn-1");
    expect(await envelope).toBe("no_answer");
    expect(cuActionConsent.pendingIds()).toHaveLength(1);
    out.onClientDisconnected("conn-2");
    expect(await action).toBe("no_answer");
  });

  test("before the server exists there is nobody to ask, so the answer is no", async () => {
    const { ctx } = boot();
    expect(await ctx.gateDepsFor("conn-1").requestApproval(ENVELOPE)).toBe("denied");
  });

  test("a kind neither broker knows is an error, never a prompt of the other kind", () => {
    const { ctx, sent } = bound();
    const unknown = { ...ACTION, promptKind: "other" } as unknown as CuActionApprovalInput;
    expect(() => ctx.gateDepsFor("conn-1").requestApproval(unknown)).toThrow(
      "unrecognised computer-use approval kind",
    );
    expect(sent).toEqual([]);
  });
});

describe("the model's binding (OR-MCU-1)", () => {
  test("only to a session this process holds open, only while computer use is on, and never with a way to open one", async () => {
    const gate = gateDeps();
    const sessionId = await openDefault(gate.deps);
    try {
      // Off by default, although the session is open.
      expect(boot().out.computerUseFor(sessionId)).toBeUndefined();

      fixture.writeToml("[computer_use]\nenabled = true\n");
      const { out } = boot();
      expect(out.computerUseFor("no-such-session")).toBeUndefined();
      const binding = out.computerUseFor(sessionId);
      if (binding === undefined) throw new Error("no binding for an open session");
      expect(binding.session).toEqual({ sessionId, lane: "browser" });
      expect(Object.keys(binding.gateDeps).sort()).toEqual([
        "config",
        "db",
        "enforced",
        "requestApproval",
      ]);
      // An action asks through the channel of the connection that opened the session, never through this one.
      expect(await binding.gateDeps.requestApproval(ACTION)).toBe(false);
      fixture.policy.disabled.add("computer_use");
      expect(binding.gateDeps.enforced.capabilitiesDisabled.has("computer_use")).toBe(true);
    } finally {
      await closeSession(sessionId, gate.deps);
      gate.db.close();
    }
  });
});

test("a session an earlier process left open is closed at the start; the snapshot retention has its stop", () => {
  insertSession(fixture.db, { id: "old", lane: "browser", envelopeJson: "{}", openedAt: 1 });
  boot();
  expect(
    fixture.db
      .query("SELECT close_reason FROM cu_session WHERE id = 'old' AND closed_at > 1")
      .get(),
  ).toEqual({ close_reason: "orphaned_by_gateway_restart" });
  expect(fixture.stops).toHaveLength(1);
});

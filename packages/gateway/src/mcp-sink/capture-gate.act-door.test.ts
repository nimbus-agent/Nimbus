import { beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_MCP_SINK_CONFIG } from "../config/mcp-sink-toml.ts";
import { ACTION_DESTINATION_UNCHECKED } from "./capture-act.ts";
import { resolveCaptureCapability } from "./capture-capability.ts";
import {
  acceptCapture,
  captureStateFor,
  captureStatus,
  listCaptures,
  purgeCapture,
  rejectCapture,
  revokeCapture,
  submitCapture,
} from "./capture-gate.ts";
import type { CaptureStore } from "./capture-store.ts";
import { CaptureError } from "./capture-types.ts";
import {
  codeOf,
  codeOfAsync,
  MCP,
  NOTE,
  OPEN,
  OWNER,
  onConfig,
  setupCaptureGateTests,
} from "./testing/capture-gate.test-helpers.ts";

const fixture = setupCaptureGateTests();
const { auditRows } = fixture;

describe("act door — submit (PR 3)", () => {
  const ACT = {
    kind: "action",
    payload: { actionType: "slack.message.post", input: { text: "hi" }, summary: "why" },
  };
  let verdict: "proposable" | "denied" | "unknown";
  let configured: boolean;
  beforeEach(() => {
    fixture.cap = onConfig({ kinds: ["note", "decision", "action"], actionMaxPending: 2 });
    verdict = "proposable";
    configured = true;
    fixture.deps = {
      ...fixture.deps,
      classifyAction: () =>
        verdict === "proposable"
          ? { kind: "proposable", basis: "approved" }
          : verdict === "denied"
            ? { kind: "denied", class: "vcs" }
            : { kind: "unknown" },
      verifyActionDefinition: () => Promise.resolve({ ok: true }),
      isServiceConfigured: () => Promise.resolve(configured),
      listProposableActionTypes: () => Promise.resolve(["slack.message.post"]),
    };
  });
  test("stores proposed with expires_at = now + ttl; audited with actionType; no item", async () => {
    const out = await submitCapture(fixture.deps, MCP, ACT);
    expect(out).toEqual({
      id: "cap_1",
      state: "proposed",
      expiresAt: fixture.clock + 24 * 3_600_000,
    });
    expect(fixture.deps.store.get("cap_1")?.itemId).toBeNull();
    expect(JSON.parse(auditRows().at(-1)?.action_json ?? "{}")).toMatchObject({
      kind: "action",
      actionType: "slack.message.post",
    });
  });
  test("mcp_action locked: refused DISABLED, unaudited (step 1)", async () => {
    fixture.cap = resolveCaptureCapability(
      { ok: true, config: { ...DEFAULT_MCP_SINK_CONFIG, enabled: true, kinds: ["action"] } },
      { capabilitiesDisabled: new Set(["mcp_action"]) },
    );
    expect(await codeOfAsync(() => submitCapture(fixture.deps, MCP, ACT))).toBe(
      "ERR_CAPTURE_DISABLED",
    );
    expect(auditRows()).toEqual([]);
  });
  test("5a not proposable / unknown: refused and audited", async () => {
    verdict = "denied";
    expect(await codeOfAsync(() => submitCapture(fixture.deps, MCP, ACT))).toBe(
      "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
    );
    verdict = "unknown";
    expect(await codeOfAsync(() => submitCapture(fixture.deps, MCP, ACT))).toBe(
      "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
    );
    expect(auditRows().filter((r) => r.hitl_status === "rejected")).toHaveLength(2);
  });
  test("5a a not_yet_offered write: refused, and the refusal names the class", async () => {
    fixture.deps = {
      ...fixture.deps,
      classifyAction: () => ({ kind: "denied", class: "not_yet_offered" }),
    };
    const act = {
      kind: "action",
      payload: { actionType: "jira.issue.transition", input: {}, summary: "why" },
    };
    let caught: unknown;
    try {
      await submitCapture(fixture.deps, MCP, act);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(CaptureError);
    expect((caught as CaptureError).code).toBe("ERR_CAPTURE_ACTION_NOT_PROPOSABLE");
    expect((caught as CaptureError).message).toContain(
      "jira.issue.transition cannot be proposed (not_yet_offered)",
    );
    expect(auditRows().filter((r) => r.hitl_status === "rejected")).toHaveLength(1);
  });
  test("deps absent: refused NOT_PROPOSABLE (fail-closed)", async () => {
    const { classifyAction: _c, ...rest } = fixture.deps;
    expect(await codeOfAsync(() => submitCapture(rest, MCP, ACT))).toBe(
      "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
    );
  });
  test("5a destination refused (OR1/OR2): ERR_CAPTURE_ACTION_REFUSED, nothing stored, one audit row", async () => {
    const seen: Array<[string, unknown]> = [];
    fixture.deps = {
      ...fixture.deps,
      actionDestinationRefusal: (t, input) => {
        seen.push([t, input]);
        return "the fixed reason";
      },
    };
    let caught: unknown;
    try {
      await submitCapture(fixture.deps, MCP, ACT);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(CaptureError);
    expect((caught as CaptureError).code).toBe("ERR_CAPTURE_ACTION_REFUSED");
    expect((caught as CaptureError).message).toBe("ERR_CAPTURE_ACTION_REFUSED: the fixed reason");
    expect(fixture.deps.store.get("cap_1")).toBeUndefined();
    const rejected = auditRows().filter((r) => r.hitl_status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(JSON.parse(rejected[0]?.action_json ?? "{}")).toMatchObject({
      kind: "action",
      outcome: "ERR_CAPTURE_ACTION_REFUSED",
    });
    // Called with exactly the validated actionType and input.
    expect(seen).toEqual([["slack.message.post", { text: "hi" }]]);
  });
  test("5a a throwing destination check refuses (fail closed) with its fixed text", async () => {
    fixture.deps = {
      ...fixture.deps,
      actionDestinationRefusal: () => {
        throw new Error("policy unreadable");
      },
    };
    let caught: unknown;
    try {
      await submitCapture(fixture.deps, MCP, ACT);
    } catch (e) {
      caught = e;
    }
    expect((caught as CaptureError).code).toBe("ERR_CAPTURE_ACTION_REFUSED");
    expect((caught as CaptureError).message).toContain(ACTION_DESTINATION_UNCHECKED);
    expect((caught as CaptureError).message).not.toContain("policy unreadable");
  });
  test("5a destination allowed (undefined): queued as before", async () => {
    fixture.deps = { ...fixture.deps, actionDestinationRefusal: () => undefined };
    expect((await submitCapture(fixture.deps, MCP, ACT)).state).toBe("proposed");
  });
  test("5b unconfigured connector: refused and audited", async () => {
    configured = false;
    expect(await codeOfAsync(() => submitCapture(fixture.deps, MCP, ACT))).toBe(
      "ERR_CAPTURE_CONNECTOR_UNCONFIGURED",
    );
  });
  test("action and native pending caps are separate", async () => {
    await submitCapture(fixture.deps, MCP, ACT);
    await submitCapture(fixture.deps, MCP, ACT);
    expect(await codeOfAsync(() => submitCapture(fixture.deps, MCP, ACT))).toBe(
      "ERR_CAPTURE_QUEUE_FULL",
    );
    const d = await submitCapture(fixture.deps, MCP, {
      kind: "decision",
      payload: { statement: "s" },
    });
    expect(d.state).toBe("proposed");
  });
  test("lazy expiry: listing after the TTL shows expired, with one expire audit row", async () => {
    await submitCapture(fixture.deps, MCP, ACT);
    fixture.clock += 24 * 3_600_000;
    expect(listCaptures(fixture.deps, OWNER, {}).captures[0]?.state).toBe("expired");
    expect(auditRows().filter((r) => r.action_type === "capture.action.expire")).toHaveLength(1);
  });
  test("reject works on a proposed action; revoke refuses on any action", async () => {
    await submitCapture(fixture.deps, MCP, ACT);
    expect(codeOf(() => revokeCapture(fixture.deps, OWNER, "cap_1"))).toBe("ERR_CAPTURE_STATE");
    expect(rejectCapture(fixture.deps, OWNER, "cap_1").state).toBe("rejected");
  });
  test("purge deletes a finished action and audits it without the payload", async () => {
    await submitCapture(fixture.deps, MCP, ACT);
    expect(fixture.deps.store.claimAction("cap_1", fixture.clock)).toBe(true);
    expect(
      fixture.deps.store.finalizeAction(
        "cap_1",
        "executed",
        { outcomeRef: "https://x" },
        fixture.clock,
      ),
    ).toBe(true);
    fixture.clock += 7;
    expect(purgeCapture(fixture.deps, OWNER, "cap_1")).toEqual({ id: "cap_1", state: "purged" });
    expect(fixture.deps.store.get("cap_1")).toBeUndefined();
    const purges = auditRows().filter((r) => r.action_type === "capture.purge");
    expect(purges).toHaveLength(1);
    expect(purges[0]?.hitl_status).toBe("not_required");
    expect(purges[0]?.session_id).toBe(OWNER.clientId);
    expect(JSON.parse(purges[0]?.action_json ?? "{}")).toEqual({
      captureId: "cap_1",
      kind: "action",
      actionType: "slack.message.post",
      priorState: "executed",
      outcome: "purged",
    });
    // Neither the agent's input nor its summary reaches the purge row.
    expect(purges[0]?.action_json).not.toContain("hi");
    expect(purges[0]?.action_json).not.toContain("why");
    // A second purge finds nothing and writes nothing.
    expect(codeOf(() => purgeCapture(fixture.deps, OWNER, "cap_1"))).toBe("ERR_CAPTURE_NOT_FOUND");
    expect(auditRows().filter((r) => r.action_type === "capture.purge")).toHaveLength(1);
  });
  test("purge accepts every finished action state: failed, rejected, expired", async () => {
    await submitCapture(fixture.deps, MCP, ACT); // cap_1 → failed
    fixture.deps.store.claimAction("cap_1", fixture.clock);
    fixture.deps.store.finalizeAction(
      "cap_1",
      "failed",
      { errorCode: "ERR_ACTION_DISPATCH" },
      fixture.clock,
    );
    await submitCapture(fixture.deps, MCP, ACT); // cap_2 → rejected
    rejectCapture(fixture.deps, OWNER, "cap_2");
    fixture.cap = onConfig({ kinds: ["note", "decision", "action"], actionMaxPending: 3 });
    await submitCapture(fixture.deps, MCP, ACT); // cap_3 → expired
    fixture.clock += 24 * 3_600_000;
    listCaptures(fixture.deps, OWNER, {});
    expect(fixture.deps.store.get("cap_3")?.state).toBe("expired");
    for (const id of ["cap_1", "cap_2", "cap_3"]) {
      expect(purgeCapture(fixture.deps, OWNER, id).state).toBe("purged");
      expect(fixture.deps.store.get(id)).toBeUndefined();
    }
    const prior = auditRows()
      .filter((r) => r.action_type === "capture.purge")
      .map((r) => (JSON.parse(r.action_json) as { priorState: string }).priorState);
    expect(prior).toEqual(["failed", "rejected", "expired"]);
  });
  test("purge refuses a proposed or executing action and leaves it untouched", async () => {
    await submitCapture(fixture.deps, MCP, ACT);
    expect(codeOf(() => purgeCapture(fixture.deps, OWNER, "cap_1"))).toBe("ERR_CAPTURE_STATE");
    expect(fixture.deps.store.get("cap_1")?.state).toBe("proposed");
    fixture.deps.store.claimAction("cap_1", fixture.clock);
    expect(codeOf(() => purgeCapture(fixture.deps, OWNER, "cap_1"))).toBe("ERR_CAPTURE_STATE");
    expect(fixture.deps.store.get("cap_1")?.state).toBe("executing");
    expect(auditRows().filter((r) => r.action_type === "capture.purge")).toEqual([]);
  });
  test("purge refuses every non-action kind (revoke is their path)", async () => {
    const n = (await submitCapture(fixture.deps, MCP, { kind: "note", payload: { body: "b" } })).id;
    const d = (
      await submitCapture(fixture.deps, MCP, { kind: "decision", payload: { statement: "s" } })
    ).id;
    rejectCapture(fixture.deps, OWNER, d);
    for (const id of [n, d]) {
      expect(codeOf(() => purgeCapture(fixture.deps, OWNER, id))).toBe("ERR_CAPTURE_STATE");
      expect(fixture.deps.store.get(id)).toBeDefined();
    }
  });
  test("purge is owner-only and works with the sink switched off", async () => {
    await submitCapture(fixture.deps, MCP, ACT);
    rejectCapture(fixture.deps, OWNER, "cap_1");
    expect(codeOf(() => purgeCapture(fixture.deps, MCP, "cap_1"))).toBe(
      "ERR_CAPTURE_FORBIDDEN_CLIENT",
    );
    expect(fixture.deps.store.get("cap_1")?.state).toBe("rejected");
    fixture.cap = resolveCaptureCapability({ ok: true, config: DEFAULT_MCP_SINK_CONFIG }, OPEN);
    expect(fixture.cap.enabled).toBe(false);
    expect(purgeCapture(fixture.deps, OWNER, "cap_1").state).toBe("purged");
  });
  test("purge that loses a race writes no audit row and reports the race", async () => {
    await submitCapture(fixture.deps, MCP, ACT);
    rejectCapture(fixture.deps, OWNER, "cap_1");
    const real = fixture.deps.store;
    const racing = Object.create(real) as CaptureStore;
    racing.deleteFinishedAction = () => false;
    expect(codeOf(() => purgeCapture({ ...fixture.deps, store: racing }, OWNER, "cap_1"))).toBe(
      "ERR_CAPTURE_STATE",
    );
    expect(auditRows().filter((r) => r.action_type === "capture.purge")).toEqual([]);
    expect(real.get("cap_1")?.state).toBe("rejected");
  });
  test("a mcp_action lock after submit freezes accept; reject still works (Review Focus 3)", async () => {
    await submitCapture(fixture.deps, MCP, ACT);
    fixture.cap = resolveCaptureCapability(
      {
        ok: true,
        config: { ...DEFAULT_MCP_SINK_CONFIG, enabled: true, kinds: ["note", "action"] },
      },
      { capabilitiesDisabled: new Set(["mcp_action"]) },
    );
    const exec = { execute: () => Promise.resolve({ status: "ok" as const, result: {} }) };
    expect(
      await codeOfAsync(() => Promise.resolve(acceptCapture(fixture.deps, OWNER, "cap_1", exec))),
    ).toBe("ERR_CAPTURE_DISABLED");
    expect(fixture.deps.store.get("cap_1")?.state).toBe("proposed");
    expect(rejectCapture(fixture.deps, OWNER, "cap_1").state).toBe("rejected");
  });
  test("captureStateFor: mcp only, no payload, NOT_FOUND for unknown", async () => {
    await submitCapture(fixture.deps, MCP, ACT);
    expect(captureStateFor(fixture.deps, MCP, "cap_1")).toEqual({
      kind: "action",
      state: "proposed",
      expiresAt: fixture.clock + 24 * 3_600_000,
    });
    expect(codeOf(() => captureStateFor(fixture.deps, OWNER, "cap_1"))).toBe(
      "ERR_CAPTURE_FORBIDDEN_CLIENT",
    );
    expect(codeOf(() => captureStateFor(fixture.deps, MCP, "cap_9"))).toBe("ERR_CAPTURE_NOT_FOUND");
  });
  test("captureStatus reports the act-door fields", async () => {
    await submitCapture(fixture.deps, MCP, ACT);
    expect(await captureStatus(fixture.deps)).toMatchObject({
      actionEnabled: true,
      proposableActionTypes: ["slack.message.post"],
      actionPending: 1,
      actionMaxPending: 2,
      actionTtlHours: 24,
      actionExpiringWithinHour: 0,
      pending: 0,
    });
  });
});

describe("AD4 (OR-AD-20): the submit row names the submitting connection", () => {
  test("a stored proposal's hashed JSON holds the connection id beside the label", async () => {
    await submitCapture(fixture.deps, MCP, NOTE);
    const j = JSON.parse(auditRows()[0]?.action_json ?? "{}") as Record<string, unknown>;
    expect(j).toMatchObject({ connection: MCP.clientId, outcome: "captured" });
  });
});

describe("submitCapture: where the label came from (AD7a, D-AD-13)", () => {
  test("with no source the label is a declared client name", async () => {
    await submitCapture(fixture.deps, MCP, NOTE);
    expect(fixture.deps.store.get("cap_1")).toMatchObject({
      clientLabel: "claude-code",
      labelSource: "declared",
    });
  });

  test('exactly "kit" beside a label is stored as kit', async () => {
    await submitCapture(fixture.deps, MCP, { ...NOTE, labelSource: "kit" });
    expect(fixture.deps.store.get("cap_1")).toMatchObject({
      clientLabel: "claude-code",
      labelSource: "kit",
    });
  });

  test("any other value, and a kit source with no label, read as declared", async () => {
    const others: unknown[] = ["KIT", "verified", "owner", 1, true, null, { kit: true }, ["kit"]];
    for (const [i, labelSource] of others.entries()) {
      await submitCapture(fixture.deps, MCP, { ...NOTE, labelSource });
      expect(fixture.deps.store.get(`cap_${String(i + 1)}`)?.labelSource, String(labelSource)).toBe(
        "declared",
      );
    }
    const { clientLabel: _dropped, ...unlabelled } = NOTE;
    await submitCapture(fixture.deps, MCP, { ...unlabelled, labelSource: "kit" });
    expect(fixture.deps.store.get(`cap_${String(others.length + 1)}`)).toMatchObject({
      clientLabel: null,
      labelSource: "declared",
    });
  });

  test("the source changes nothing but its own column: same result, same item, same audit row", async () => {
    const declared = await submitCapture(fixture.deps, MCP, NOTE);
    const kit = await submitCapture(fixture.deps, MCP, { ...NOTE, labelSource: "kit" });
    expect(declared).toEqual({ id: "cap_1", state: "live" });
    expect(kit).toEqual({ id: "cap_2", state: "live" });
    const strip = (id: string) => {
      const {
        id: _id,
        itemId: _item,
        labelSource: _source,
        ...rest
      } = fixture.deps.store.get(id) ?? {};
      return rest;
    };
    expect(strip("cap_2")).toEqual(strip("cap_1"));
    const [a, b] = auditRows();
    const facts = (json: string | undefined) => {
      const { captureId: _c, ...rest } = JSON.parse(json ?? "{}") as Record<string, unknown>;
      return rest;
    };
    expect(facts(b?.action_json)).toEqual(facts(a?.action_json));
    expect([a?.hitl_status, b?.hitl_status]).toEqual(["not_required", "not_required"]);
  });
});

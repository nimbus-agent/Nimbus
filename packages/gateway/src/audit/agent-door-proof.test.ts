/**
 * Phase 28 AD4 (Task 5): the reader behind `audit.proveByProposer` and `audit.listByDoor`. One
 * fixture database per case, every row written through the real `appendAuditEntry`,
 * `appendEgressEntry`, `pruneEgress` and the real executor, so the shapes are the production ones.
 * What the reader may conclude: these proposals were recorded, the owner's gate decided this many,
 * and the two ledgers agree capture by capture. What it may not: which program sent them.
 */
import { describe, expect, setSystemTime, test } from "bun:test";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { makeEgressSink } from "../egress/egress-ledger.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../engine/executor.ts";
import { escapeUnverifiedLine } from "../engine/proposer-block.ts";
import { classifyAuditRow, listByDoor } from "./agent-door-proof.ts";
import {
  codesOf,
  idOf,
  setupAgentDoorProofTests,
  T0,
  WRITE,
} from "./testing/agent-door-proof.test-helpers.ts";

const scene = setupAgentDoorProofTests();
const { submit, accept, outcome, dispatch, executed, prove } = scene;

/** A refused submit, as `refuseAudited` writes it (no capture id). */
function refusedSubmit(at: number, label: string | null, connection = "conn-1"): void {
  appendAuditEntry(scene.db, {
    actionType: "capture.submit",
    hitlStatus: "rejected",
    actionJson: JSON.stringify({
      kind: "action",
      clientLabel: label,
      connection,
      outcome: "ERR_CAPTURE_ACTION_NOT_PROPOSABLE",
    }),
    timestamp: at,
    sessionId: connection,
  });
}

function expire(id: string, at: number): void {
  appendAuditEntry(scene.db, {
    actionType: "capture.action.expire",
    hitlStatus: "not_required",
    actionJson: JSON.stringify({ captureId: id, expiredAt: at, outcome: "expired" }),
    timestamp: at,
    sessionId: "gateway-boot",
  });
}

function reject(id: string, at: number): void {
  appendAuditEntry(scene.db, {
    actionType: "capture.reject",
    hitlStatus: "rejected",
    actionJson: JSON.stringify({ captureId: id, kind: "action", outcome: "rejected" }),
    timestamp: at,
    sessionId: "owner-cli",
  });
}

describe("classifyAuditRow - the anchored match", () => {
  const ID = idOf(1);
  const gate = (extraInput: string): string =>
    `{"action":{"type":"slack.message.post","proposer":{"door":"agent","captureId":"${ID}","label":"x","labelSource":"declared"},"origin":"agent","payload":{"mcpToolId":"slack_message_post","input":${extraInput}}},"answerSource":"human"}`;

  test("a gateway-written agent row is an agent row with its capture, label and source", () => {
    expect(classifyAuditRow("slack.message.post", gate("{}"))).toMatchObject({
      door: "agent",
      subStep: false,
      captureId: ID,
      label: "x",
      labelSource: "declared",
    });
  });

  test("a proposer object FORGED inside an input is not an agent row", () => {
    const forged = `{"action":{"type":"slack.message.post","payload":{"mcpToolId":"slack_message_post","input":{"proposer":{"door":"agent","captureId":"${ID}","label":"x","labelSource":"declared"}}}},"answerSource":"human"}`;
    expect(classifyAuditRow("slack.message.post", forged).door).toBe("other");
    // Even a forged copy of the whole prefix (an input object that spells it out) is not at the anchor.
    const spelled = `{"action":{"type":"slack.message.post","payload":{"mcpToolId":"m","input":{"action":{"type":"x","proposer":{"door":"agent","captureId":"${ID}","label":"x","labelSource":"declared"}}}}}}`;
    expect(classifyAuditRow("slack.message.post", spelled).door).toBe("other");
    const nested = `{"action":{"type":"x","payload":{"a":"{\\"action\\":{\\"type\\":\\"x\\",\\"proposer\\":{\\"door\\":\\"agent\\"}}}"}}}`;
    expect(classifyAuditRow("x", nested).door).toBe("other");
  });

  test("an incident-linked row (IC4) is neither an agent, a model nor a workflow row", () => {
    // The link is the row's first key; whatever follows, the classifier's anchors do not match it.
    const link = '{"incident":{"id":"inc_0123456789abcdef","version":2}';
    const owner = `${link},"action":{"type":"slack.message.post","payload":{}},"answerSource":"human"}`;
    expect(classifyAuditRow("slack.message.post", owner).door).toBe("other");
    // even a linked row that spells out an agent action after the link is not an agent row
    const spelled = `${link},"action":{"type":"slack.message.post","proposer":{"door":"agent","captureId":"${ID}","label":"x","labelSource":"declared"},"origin":"agent"}}`;
    expect(classifyAuditRow("slack.message.post", spelled).door).toBe("other");
  });

  test("a row cut by the audit cap is still classified from its prefix", () => {
    const cut = `${gate(`{"body":"${"y".repeat(5000)}"}`).slice(0, 4096)}…[truncated]`;
    expect(classifyAuditRow("slack.message.post", cut)).toMatchObject({
      door: "agent",
      captureId: ID,
    });
  });

  test("the label and its escapes decode exactly (quotes, backslashes, astral, lone surrogates)", () => {
    const label = `"\\${String.fromCodePoint(0x1f600)}${String.fromCharCode(0xd800)}x`;
    const row = `{"action":{"type":"t","proposer":${JSON.stringify({ door: "agent", captureId: ID, label, labelSource: "kit" })},"payload":{}}}`;
    expect(classifyAuditRow("t", row)).toMatchObject({ door: "agent", label, labelSource: "kit" });
  });

  test("a sub-step row names its capture; a model, a workflow and an owner row are told apart", () => {
    expect(
      classifyAuditRow(
        "jira.before.read",
        `{"onBehalfOf":{"door":"agent","captureId":"${ID}"},"action":{"type":"jira.before.read","payload":{}}}`,
      ),
    ).toMatchObject({ door: "agent", subStep: true, captureId: ID });
    expect(
      classifyAuditRow(
        "t",
        `{"action":{"type":"t","origin":"model","payload":{}},"answerSource":"human"}`,
      ).door,
    ).toBe("model");
    expect(
      classifyAuditRow(
        "t",
        `{"action":{"type":"t","provenance":{"kind":"owner_workflow","workflowId":"w"},"payload":{}}}`,
      ).door,
    ).toBe("workflow");
    expect(classifyAuditRow("t", `{"action":{"type":"t","payload":{}}}`).door).toBe("other");
    expect(classifyAuditRow("t", "not json at all").door).toBe("other");
  });

  test("the pre-AD4 two-field projection is an agent row without a label", () => {
    const old = `{"action":{"type":"t","proposer":{"door":"agent","captureId":"${ID}"},"origin":"agent","payload":{}}}`;
    expect(classifyAuditRow("t", old)).toMatchObject({
      door: "agent",
      captureId: ID,
      legacyProjection: true,
    });
  });

  test("a malformed capture id in an agent-shaped row is not an agent row", () => {
    const bad = `{"action":{"type":"t","proposer":{"door":"agent","captureId":"cap_x","label":null,"labelSource":"declared"},"payload":{}}}`;
    expect(classifyAuditRow("t", bad).door).toBe("other");
  });
});

describe("proveByProposer - counts", () => {
  test("a correct history of one executed proposal: counts per label, ledgers agree, completeness ok", async () => {
    await executed(1, T0);
    const p = prove();
    expect(p.labelsVerified).toBe(false);
    expect(p.completeness.status).toBe("ok");
    expect(p.completeness.mismatches).toEqual([]);
    expect(p.completeness.checkedCaptures).toBe(1);
    expect(p.groups).toEqual([
      {
        label: "claude-desktop",
        labelSource: "declared",
        proposed: 1,
        refusedAtSubmit: 0,
        approved: 1,
        declined: 0,
        executed: 1,
        failed: 0,
        expired: 0,
        waiting: 0,
        dispatches: 1,
        connections: 1,
      },
    ]);
  });

  test("a mixed history: declined, rejected at the prompt, expired, waiting, failed, with sub-steps - all agree", async () => {
    await executed(1, T0, { withBefore: true });
    // Declined from the queue.
    submit(idOf(2), T0 + 100);
    reject(idOf(2), T0 + 110);
    // The owner said no at the prompt: a rejected gate row and a blocked ledger row.
    submit(idOf(3), T0 + 200);
    accept(idOf(3), T0 + 210);
    await dispatch(idOf(3), T0 + 220, { approve: false });
    outcome(idOf(3), T0 + 230, "rejected");
    // Expired.
    submit(idOf(4), T0 + 300);
    expire(idOf(4), T0 + 400);
    // Still waiting.
    submit(idOf(5), T0 + 500);
    // Failed after an approval (the connector threw is not modelled; the outcome row is).
    submit(idOf(6), T0 + 600);
    accept(idOf(6), T0 + 610);
    await dispatch(idOf(6), T0 + 620);
    outcome(idOf(6), T0 + 630, "failed");
    // A refused submit.
    refusedSubmit(T0 + 700, "claude-desktop");
    const p = prove();
    expect(codesOf(p)).toEqual([]);
    expect(p.completeness.status).toBe("ok");
    expect(p.groups).toHaveLength(1);
    expect(p.groups[0]).toMatchObject({
      label: "claude-desktop",
      proposed: 6,
      refusedAtSubmit: 1,
      approved: 2,
      declined: 2,
      executed: 1,
      failed: 1,
      expired: 1,
      waiting: 1,
      dispatches: 2,
      connections: 1,
    });
  });

  test("two labels, a null label, and connections counted per label", async () => {
    await executed(1, T0, { label: "a", connection: "c1" });
    await executed(2, T0 + 100, { label: "a", connection: "c2" });
    await executed(3, T0 + 200, { label: null, connection: "c3" });
    const p = prove();
    expect(p.groups.map((g) => [g.label, g.proposed, g.connections])).toEqual([
      [null, 1, 1],
      ["a", 2, 2],
    ]);
    expect(p.completeness.status).toBe("ok");
  });

  test("every label is escaped for display by the approval prompt's own function", async () => {
    const nasty = `evil\n${String.fromCharCode(0x1b)}[2J"x\\`;
    await executed(1, T0, { label: nasty });
    const p = prove();
    expect(p.groups[0]?.label).toBe(escapeUnverifiedLine(nasty));
    expect(p.groups[0]?.label).not.toContain("\n");
    expect(p.groups[0]?.label).not.toContain(String.fromCharCode(0x1b));
  });

  test("--proposer keeps the groups whose label is the declared one and hides no mismatch", async () => {
    await executed(1, T0, { label: "a" });
    await executed(2, T0 + 100, { label: 'q"b' });
    expect(prove({ byLabel: "a" }).groups.map((g) => g.label)).toEqual(["a"]);
    expect(prove({ byLabel: 'q"b' }).groups).toHaveLength(1);
    // ONE form: the argument is the label as declared, so its escaped form is what is compared.
    expect(prove({ byLabel: escapeUnverifiedLine('q"b') }).groups).toHaveLength(0);
    expect(prove({ byLabel: "nobody" }).groups).toEqual([]);
    scene.db.run("DELETE FROM egress_ledger WHERE source_id = ?", [`agent:${idOf(2)}`]);
    expect(codesOf(prove({ byLabel: "a" }))).not.toEqual([]);
  });

  test("the window selects the events counted; a submit row older than the window does not break the check", async () => {
    await executed(1, T0);
    const p = prove({ sinceMs: T0 + 15 });
    expect(p.completeness.status).toBe("ok");
    expect(p.groups[0]).toMatchObject({ proposed: 0, approved: 1, executed: 1, dispatches: 1 });
  });

  test("a forged proposer object inside an owner action's input is not counted", async () => {
    setSystemTime(new Date(T0));
    const exec = new ToolExecutor(
      { requestApproval: async () => ({ approved: true, answerSource: "human" as const }) },
      { recordAudit: (e) => appendAuditEntry(scene.db, e) },
      { dispatch: async () => ({ ok: true }) },
      undefined,
      makeEgressSink(scene.db),
      NO_POLICY_OVERLAY,
      () => "team",
    );
    await exec.execute({
      type: WRITE,
      payload: {
        mcpToolId: "slack_message_post",
        input: {
          action: {
            type: "x",
            proposer: {
              door: "agent",
              captureId: idOf(9),
              label: "forged",
              labelSource: "declared",
            },
          },
          text: "hi",
          proposer: { door: "agent", captureId: idOf(9), label: "forged", labelSource: "declared" },
        },
      },
    });
    const p = prove();
    expect(p.groups).toEqual([]);
    expect(p.completeness.checkedCaptures).toBe(0);
    expect(listByDoor(scene.db, { door: "agent" }).rows).toEqual([]);
    expect(listByDoor(scene.db, { door: "other" }).rows).toHaveLength(1);
  });
});

describe("rows written between AD1 and AD4 (the two-field projection)", () => {
  test("they are agent rows without a label, and their capture is not checked", () => {
    const id = idOf(1);
    submit(id, T0);
    accept(id, T0 + 10, { preVersion: true });
    appendAuditEntry(scene.db, {
      actionType: WRITE,
      hitlStatus: "approved",
      actionJson: `{"action":{"type":"${WRITE}","proposer":{"door":"agent","captureId":"${id}"},"origin":"agent","payload":{}},"answerSource":"human"}`,
      timestamp: T0 + 20,
    });
    outcome(id, T0 + 30, "executed");
    const p = prove();
    expect(p.completeness.status).toBe("ok");
    expect(p.completeness.notChecked.preVersionCaptures).toBe(1);
    const rows = listByDoor(scene.db, { door: "agent" }).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ captureId: id, subStep: false });
    expect(rows[0]).not.toHaveProperty("label");
  });

  test("a refused submit is counted under its label and connection, in the window only", () => {
    refusedSubmit(T0, "refused-label", "conn-9");
    refusedSubmit(T0 + 5_000, "refused-label", "conn-10");
    const p = prove({ untilMs: T0 + 1_000 });
    expect(p.groups).toMatchObject([
      { label: "refused-label", refusedAtSubmit: 1, connections: 1, proposed: 0 },
    ]);
  });
});

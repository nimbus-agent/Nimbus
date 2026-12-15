/**
 * Phase 12 acceptance criterion 4, end to end (slice 5, T10), on BOTH doors a triage can come through:
 * the owner's `security.triage` (the IPC path the CLI uses) and the model door (I53) with the security
 * rows enabled. Read as: no WRITE reaches the vendor without a person's yes. The before-state preview the
 * same criterion requires IS a vendor read before the prompt (with its own egress row, I29).
 *
 *   - rejected: `audit_log.hitl_status = 'rejected'`, the write tool is called zero times, and the only
 *     vendor-bound dispatch is the before-read;
 *   - approved: exactly one write call, with the exact input, and an egress row appended before it.
 *
 * Real `ToolExecutor`, real SQLite audit rows, a fake connector dispatcher standing in for the vendor.
 * What the audit row shows: the input keys the audit key regex treats as secret-like (`issueKey`,
 * `hotspotKey`, `secret_revoked`: "key" and "secret") are redacted there and in the egress summary, as
 * for every other `*Key` row; the approval prompt shows them in full.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { NOW } from "../agents/_lib/__fixtures__/security-seed.ts";
import { isModelOfferableRow } from "../connectors/connector-writes/model-offerable.ts";
import { SECURITY_ROWS } from "../connectors/connector-writes/security.ts";
import type { ConnectorWriteRow } from "../connectors/connector-writes/types.ts";
import { mcpClientToolKey } from "../connectors/lazy-mesh/tool-map.ts";
import type { EgressEntry } from "../egress/egress-record.ts";
import { isBeforeReadActionType } from "../engine/before-state.ts";
import { buildConnectorWriteAgentTools } from "../engine/connector-write-agent-tools.ts";
import { NO_POLICY_OVERLAY } from "../engine/executor.ts";
import { buildModelWriteExecutor, buildSecurityTriageExecutor } from "../engine/run-ask.ts";
import type { AnswerSource, ConnectorDispatcher, PlannedAction } from "../engine/types.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { type ConsentCoordinator, humanOnlyConsent, observeAsks } from "../ipc/consent.ts";
import { dispatchSecurityTriageRpc, type SecurityTriageReply } from "../ipc/security-triage-rpc.ts";

let db: Database;
let localIndex: LocalIndex;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  localIndex = new LocalIndex(db);
  upsertIndexedItem(db, {
    service: "sonarqube",
    type: "code_issue",
    externalId: "AX-1",
    title: "SQL injection",
    modifiedAt: NOW,
    syncedAt: NOW,
    metadata: { type: "VULNERABILITY", severity: "MAJOR", status: "OPEN" },
  });
  upsertIndexedItem(db, {
    service: "gitguardian",
    type: "secret_incident",
    externalId: "77",
    title: "AWS key",
    modifiedAt: NOW,
    syncedAt: NOW,
    metadata: { status: "TRIGGERED" },
  });
});
afterEach(() => {
  db.close();
});

const SONAR_BEFORE = { key: "AX-1", issueStatus: "OPEN", status: "OPEN", type: "VULNERABILITY" };
const GG_BEFORE = { id: 77, status: "TRIGGERED", secret_revoked: null, severity: "high" };

/** Everything that left for the "vendor", and every egress row, in one ordered log. */
type World = {
  readonly log: string[];
  readonly dispatched: PlannedAction[];
  readonly prompts: string[];
  readonly egress: EgressEntry[];
  readonly dispatcher: ConnectorDispatcher;
  readonly consent: ConsentCoordinator;
};

function world(
  approve: boolean,
  source: AnswerSource = "human",
  sonarBefore: Readonly<Record<string, unknown>> = SONAR_BEFORE,
): World {
  const log: string[] = [];
  const dispatched: PlannedAction[] = [];
  const prompts: string[] = [];
  const egress: EgressEntry[] = [];
  const dispatcher: ConnectorDispatcher = {
    async dispatch(a) {
      dispatched.push(a);
      log.push(`dispatch ${a.type}`);
      if (!isBeforeReadActionType(a.type)) return { ok: true };
      return a.type.startsWith("sonarqube.") ? sonarBefore : GG_BEFORE;
    },
  };
  const consent: ConsentCoordinator = {
    requestConsent: async (_c, p) => {
      prompts.push(p.prompt);
      return { approved: approve, answerSource: source };
    },
    requestConfirmedConsent: async (_c, p) => {
      prompts.push(p.prompt);
      return { approved: approve, typed: p.confirmText, answerSource: source };
    },
    rejectAllPending(): void {},
    pendingCount: () => 0,
  };
  return { log, dispatched, prompts, egress, dispatcher, consent };
}

function egressSink(w: World) {
  return {
    append: (e: EgressEntry) => {
      w.egress.push(e);
      w.log.push(`egress ${e.method}`);
    },
  };
}

/** The IPC path exactly as production binds it: human-only consent around the owner's channel. */
async function ownerTriage(
  w: World,
  params: Record<string, unknown>,
): Promise<SecurityTriageReply> {
  const out = await dispatchSecurityTriageRpc(
    "security.triage",
    params,
    {
      db,
      ready: () => true,
      projectRepos: () => ({}),
      sonarqubeBase: async () => null,
      makeExecutor: ({ clientId, onNonHuman, onAsk }) =>
        buildSecurityTriageExecutor({
          clientId,
          consentCoordinator: observeAsks(humanOnlyConsent(w.consent, onNonHuman), onAsk),
          localIndex,
          dispatcher: w.dispatcher,
          egressSink: egressSink(w),
          policyHitl: NO_POLICY_OVERLAY,
          previewCredentialFor: () => "team",
          getTribalKbConfig: () => undefined,
        }),
    },
    { kind: "cli", clientId: "cli-1" },
  );
  if (out.kind !== "hit") throw new Error("miss");
  return out.value;
}

function auditRows(type: string): { hitl_status: string; action_json: string }[] {
  return db
    .query("SELECT hitl_status, action_json FROM audit_log WHERE action_type = ? ORDER BY id")
    .all(type) as { hitl_status: string; action_json: string }[];
}

const writes = (w: World) => w.dispatched.filter((a) => !isBeforeReadActionType(a.type));

describe("AC4 on the owner's door (security.triage, the CLI's path)", () => {
  test("a rejection: hitl_status rejected, zero write calls, the before-read the only vendor dispatch", async () => {
    const w = world(false);
    const out = await ownerTriage(w, {
      finding: "sonarqube:AX-1",
      verb: "suppress",
      reason: "false_positive",
      note: "not reachable",
    });
    expect(out.outcome).toBe("rejected");
    expect(writes(w)).toEqual([]);
    expect(w.dispatched.map((a) => a.type)).toEqual(["sonarqube.before.read"]);
    // The prompt showed the prior state (the before-read's select) and the note verbatim.
    expect(w.prompts).toHaveLength(1);
    expect(w.prompts[0]).toContain("OPEN");
    expect(w.prompts[0]).toContain("not reachable");
    expect(w.prompts[0]).toContain("AX-1");
    const rows = auditRows("sonarqube.issue.transition");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hitl_status).toBe("rejected");
    // What the audit row shows: `issueKey` is redacted by the audit key regex ("key"), as for every
    // other `*Key` row; the transition and the comment are kept.
    const json = rows[0]?.action_json ?? "";
    expect(JSON.parse(json)).toEqual({
      action: {
        type: "sonarqube.issue.transition",
        payload: {
          mcpToolId: "sonarqube_sonarqube_issue_transition",
          input: { issueKey: "[REDACTED]", transition: "falsepositive", comment: "not reachable" },
        },
      },
      answerSource: "human",
    });
    // The read left with its own egress row; the write's row records it as blocked, never sent (I29).
    expect(w.egress.map((e) => [e.method, e.hitlStatus, e.resultStatus])).toEqual([
      ["sonarqube.before.read", "not_required", "authorized"],
      ["sonarqube.issue.transition", "rejected", "blocked"],
    ]);
  });

  test("a before-state guard refusal (an issue already FIXED or CLOSED) is refused: no prompt, zero write calls, the guard's reason", async () => {
    for (const before of [
      { key: "AX-1", issueStatus: "FIXED", type: "VULNERABILITY" },
      { key: "AX-1", status: "CLOSED", resolution: "FIXED", type: "VULNERABILITY" },
    ]) {
      const w = world(true, "human", before);
      const out = await ownerTriage(w, { finding: "sonarqube:AX-1", verb: "reopen" });
      expect(out, JSON.stringify(before)).toEqual({
        outcome: "refused",
        finding: "sonarqube:AX-1",
        actionType: "sonarqube.issue.transition",
        reason:
          "the SonarQube issue is already fixed or closed, or its state could not be read, so a triage could not be undone",
      });
      expect(w.prompts).toEqual([]);
      expect(writes(w)).toEqual([]);
      expect(w.dispatched.map((a) => a.type)).toEqual(["sonarqube.before.read"]);
    }
  });

  test("a hotspot rejection: `hotspotKey` is redacted in the audit row, shown in full in the prompt", async () => {
    upsertIndexedItem(db, {
      service: "sonarqube",
      type: "security_hotspot",
      externalId: "HS-1",
      title: "hotspot",
      modifiedAt: NOW,
      syncedAt: NOW,
      metadata: { key: "HS-1", status: "TO_REVIEW" },
    });
    const w = world(false);
    expect((await ownerTriage(w, { finding: "sonarqube:HS-1", verb: "resolve" })).outcome).toBe(
      "rejected",
    );
    expect(writes(w)).toEqual([]);
    expect(w.dispatched.map((a) => a.type)).toEqual(["sonarqube.before.read"]);
    expect(w.prompts[0]).toContain("HS-1");
    const rows = auditRows("sonarqube.hotspot.change_status");
    expect(rows.map((r) => r.hitl_status)).toEqual(["rejected"]);
    expect(JSON.parse(rows[0]?.action_json ?? "{}").action.payload.input).toEqual({
      hotspotKey: "[REDACTED]",
      status: "REVIEWED",
      resolution: "FIXED",
    });
  });

  test("a non-human yes is a rejection too: nothing written", async () => {
    const w = world(true, "script");
    const out = await ownerTriage(w, { finding: "sonarqube:AX-1", verb: "reopen" });
    expect(out.outcome).toBe("rejected");
    expect(out.reason).toContain("only a person");
    expect(writes(w)).toEqual([]);
    expect(auditRows("sonarqube.issue.transition")[0]?.hitl_status).toBe("rejected");
  });

  test("an approval: one write call with the exact input, its egress row appended before it", async () => {
    const w = world(true);
    const out = await ownerTriage(w, { finding: "gitguardian:77", verb: "resolve", revoked: true });
    expect(out).toEqual({
      outcome: "executed",
      finding: "gitguardian:77",
      actionType: "gitguardian.incident.set_status",
    });
    expect(writes(w)).toEqual([
      {
        type: "gitguardian.incident.set_status",
        payload: {
          mcpToolId: "gitguardian_gitguardian_incident_set_status",
          input: { id: 77, status: "RESOLVED", secret_revoked: true },
        },
      },
    ]);
    expect(w.log).toEqual([
      "egress gitguardian.before.read",
      "dispatch gitguardian.before.read",
      "egress gitguardian.incident.set_status",
      "dispatch gitguardian.incident.set_status",
    ]);
    const rows = auditRows("gitguardian.incident.set_status");
    expect(rows[0]?.hitl_status).toBe("approved");
    // `secret_revoked` is redacted in the audit row ("secret"); the status is kept.
    const json = rows[0]?.action_json ?? "";
    expect(JSON.parse(json).action.payload.input).toEqual({
      id: 77,
      status: "RESOLVED",
      secret_revoked: "[REDACTED]",
    });
    // The approval prompt showed it in full.
    expect(w.prompts[0]).toContain("Secret revoked");
  });
});

describe("AC4 on the model door (I53), with the security rows enabled", () => {
  const offered = SECURITY_ROWS.filter((r) => isModelOfferableRow(r));

  async function modelTool(w: World, row: ConnectorWriteRow) {
    const service = row.actionType.split(".")[0] as string;
    const executor = buildModelWriteExecutor({
      clientId: "cli-1",
      consentCoordinator: w.consent,
      localIndex,
      dispatcher: w.dispatcher,
      egressSink: egressSink(w),
      policyHitl: NO_POLICY_OVERLAY,
      previewCredentialFor: () => "team",
      getTribalKbConfig: () => undefined,
    });
    const props: Record<string, { type: string }> = {
      issueKey: { type: "string" },
      transition: { type: "string" },
      comment: { type: "string" },
      id: { type: "number" },
      status: { type: "string" },
      secret_revoked: { type: "boolean" },
      ignore_reason: { type: "string" },
      note: { type: "string" },
    };
    const { toStandardSchema } = await import("@mastra/core/schema");
    const tools = await buildConnectorWriteAgentTools(
      {
        offerableEnabledRows: () => [row],
        listServerTools: async () => ({
          // The reader tool is listed too: an unlisted reader is no read (and the guard then refuses).
          [mcpClientToolKey(service, row.before?.tool ?? "")]: { description: "read" },
          [mcpClientToolKey(service, row.toolId)]: {
            description: "triage",
            inputSchema: toStandardSchema({ type: "object", properties: props } as Parameters<
              typeof toStandardSchema
            >[0]),
          },
        }),
        toolsEpoch: () => 1,
        recheck: () => true,
        warn: () => undefined,
      },
      () => executor,
      (_s, _t, def) => def,
      new Set(),
    );
    const tool = tools[`${service}__${row.toolId}`] as
      | { execute: (input: unknown) => Promise<unknown> }
      | undefined;
    if (tool === undefined) throw new Error(`${row.toolId} was not offered`);
    return tool;
  }

  test("the four security rows are model-offerable (the door is open, behind the owner's enable)", () => {
    expect(offered.map((r) => r.actionType).sort()).toEqual([
      "gitguardian.incident.set_status",
      "semgrep.finding.triage",
      "sonarqube.hotspot.change_status",
      "sonarqube.issue.transition",
    ]);
  });

  test("a rejection: hitl_status rejected, zero write calls, the before-read the only vendor dispatch", async () => {
    const w = world(false);
    const row = offered.find((r) => r.actionType === "sonarqube.issue.transition");
    if (row === undefined) throw new Error("no row");
    const tool = await modelTool(w, row);
    const out = await tool.execute({ issueKey: "AX-1", transition: "accept" });
    expect(out).toEqual({ declined: "the owner declined this write; nothing was sent" });
    expect(writes(w)).toEqual([]);
    expect(w.dispatched.map((a) => a.type)).toEqual(["sonarqube.before.read"]);
    expect(w.prompts).toHaveLength(1);
    expect(w.prompts[0]).toContain("Requested by: the model");
    const rows = auditRows("sonarqube.issue.transition");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.hitl_status).toBe("rejected");
  });

  test("an approval: one write call with the exact input, its egress row appended before it", async () => {
    const w = world(true);
    const row = offered.find((r) => r.actionType === "gitguardian.incident.set_status");
    if (row === undefined) throw new Error("no row");
    const tool = await modelTool(w, row);
    await tool.execute({ id: 77, status: "IGNORED", ignore_reason: "test_credential" });
    expect(writes(w)).toHaveLength(1);
    expect(writes(w)[0]).toMatchObject({
      type: "gitguardian.incident.set_status",
      origin: "model",
      payload: {
        mcpToolId: "gitguardian_gitguardian_incident_set_status",
        input: { id: 77, status: "IGNORED", ignore_reason: "test_credential" },
      },
    });
    expect(w.log).toEqual([
      "egress gitguardian.before.read",
      "dispatch gitguardian.before.read",
      "egress gitguardian.incident.set_status",
      "dispatch gitguardian.incident.set_status",
    ]);
    expect(auditRows("gitguardian.incident.set_status")[0]?.hitl_status).toBe("approved");
  });
});

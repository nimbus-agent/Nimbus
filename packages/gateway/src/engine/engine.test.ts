import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { guardConfirmPlan } from "../guard/guard-confirm.ts";
import {
  ConsentCoordinatorImpl,
  ConsentDisconnectedError,
  type ConsentSessionWriter,
} from "../ipc/consent.ts";
import {
  bindConsentChannel,
  ENGINE_SUBSYSTEM_ID,
  formatConsentPrompt,
  HITL_REQUIRED,
  ToolExecutor,
} from "./index.ts";
import { type AuditRecord, createMocks } from "./testing/engine.test-helpers.ts";
import type { AuditSink, ConnectorDispatcher, ConsentChannel, PlannedAction } from "./types.ts";

const HITL_TEST_TARGET_PATH = join(tmpdir(), "nimbus-engine-hitl-test-target");

describe("engine subsystem", () => {
  test("exports stable subsystem id", () => {
    expect(ENGINE_SUBSYSTEM_ID).toBe("nimbus-engine");
  });
});

describe("HITL_REQUIRED", () => {
  test("cannot be mutated at runtime (no Set.prototype.add on export)", () => {
    const mutable = HITL_REQUIRED as unknown as Set<string>;
    expect(() => {
      mutable.add("evil.action");
    }).toThrow();
    expect(HITL_REQUIRED.has("evil.action")).toBe(false);
  });

  test("S1-F8 — facade add() throws TypeError with a clear message", () => {
    const mutable = HITL_REQUIRED as unknown as Set<string>;
    expect(() => mutable.add("attacker.action")).toThrow(TypeError);
    expect(() => mutable.add("attacker.action")).toThrow(/immutable/i);
    expect(HITL_REQUIRED.has("attacker.action")).toBe(false);
  });

  test("S1-F7 — connector.reindex is gated for full-depth reindex consent", () => {
    expect(HITL_REQUIRED.has("connector.reindex")).toBe(true);
  });

  test("includes core destructive / outbound action types", () => {
    for (const t of [
      "file.delete",
      "file.create",
      "email.send",
      "email.draft.create",
      "calendar.event.create",
      "calendar.event.delete",
      "onedrive.delete",
      "onedrive.move",
      "pipeline.trigger",
      "deployment.apply",
      "k8s.delete",
      "incident.resolve",
      "slack.message.post",
      "teams.message.post",
      "teams.message.postChat",
      "linear.issue.create",
      "linear.issue.update",
      "linear.comment.create",
      "jira.issue.create",
      "jira.issue.update",
      "jira.comment.add",
      "notion.page.create",
      "notion.page.update",
      "notion.block.append",
      "notion.comment.create",
      "confluence.page.create",
      "confluence.page.update",
      "confluence.comment.add",
      "jenkins.build.trigger",
      "jenkins.build.abort",
      "github_actions.run.trigger",
      "github_actions.run.cancel",
      "circleci.pipeline.trigger",
      "circleci.job.cancel",
      "gitlab.pipeline.retry",
      "gitlab.pipeline.cancel",
      "pagerduty.incident.acknowledge",
      "pagerduty.incident.resolve",
      "pagerduty.incident.escalate",
      "kubernetes.rollout.restart",
      "kubernetes.pod.delete",
      "kubernetes.deployment.scale",
      "aws.ecs.service.update",
      "aws.lambda.invoke",
      "aws.ec2.instance.stop",
      "aws.ec2.instance.start",
      "azure.app_service.restart",
      "azure.aks.node_pool.scale",
      "gcp.cloud_run.deploy",
      "gcp.gke.workload.restart",
      "iac.terraform.apply",
      "iac.terraform.destroy",
      "iac.cloudformation.deploy",
      "iac.pulumi.up",
      "iac.cloudformation.changeset.discard",
      "kubernetes.manifest.apply",
    ]) {
      expect(HITL_REQUIRED.has(t)).toBe(true);
    }
  });

  test("includes extension.autoUpdate (T2 PR 3)", () => {
    expect(HITL_REQUIRED.has("extension.autoUpdate")).toBe(true);
  });

  test("includes extension.downgrade (T2 PR 3)", () => {
    expect(HITL_REQUIRED.has("extension.downgrade")).toBe(true);
  });

  test("includes tribal-knowledge KB write action types (Slice 6c / I25)", () => {
    expect(HITL_REQUIRED.has("notion.knowledge.write")).toBe(true);
    expect(HITL_REQUIRED.has("confluence.knowledge.write")).toBe(true);
  });
});

describe("ToolExecutor — HITL whitelist", () => {
  test("every HITL_REQUIRED action type triggers the consent channel", async () => {
    // A typed-confirm type (Wave 4, `guard.reveal`) is denied unasked on a plain channel (D0a).
    const wave4 = new Set(
      CONNECTOR_WRITE_ROWS.filter((r) => r.wave === 4).map((r) => r.actionType),
    );
    // A change that sends what its prompt read is refused unasked where nothing can read it.
    const pinned = new Set(
      CONNECTOR_WRITE_ROWS.filter((r) => r.before?.pinAs !== undefined).map((r) => r.actionType),
    );
    expect(pinned.size).toBe(3);
    for (const actionType of HITL_REQUIRED) {
      const m = createMocks(true);
      const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
      const out = await exec.execute({ type: actionType });
      if (wave4.has(actionType) || pinned.has(actionType) || guardConfirmPlan(actionType)) {
        expect(m.consentCalls, actionType).toHaveLength(0);
        expect(out.status, actionType).toBe("rejected");
      } else {
        expect(m.consentCalls, actionType).toHaveLength(1);
      }
    }
  });

  test("action types not in HITL_REQUIRED do not call the consent channel", async () => {
    const m = createMocks(true);
    const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
    await exec.execute({ type: "filesystem.search" });
    expect(m.consentCalls).toHaveLength(0);
  });

  test("rejected consent does not call the connector; audit shows rejected", async () => {
    const m = createMocks(true);
    m.approveNext = false;
    const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
    const action: PlannedAction = { type: "file.delete", payload: { path: HITL_TEST_TARGET_PATH } };
    const out = await exec.execute(action);
    expect(out).toEqual({ status: "rejected", reason: "User declined consent gate." });
    expect(m.dispatchCalls).toHaveLength(0);
    expect(m.auditCalls).toHaveLength(1);
    expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
    expect(m.auditCalls[0]?.actionType).toBe("file.delete");
  });

  test("audit row body redacts credential-shaped keys (S2-F2)", async () => {
    const m = createMocks(true);
    const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
    await exec.execute({
      type: "slack.message.post",
      payload: {
        mcpToolId: "slack_slack_message_post",
        input: {
          channel: "C0123",
          text: "hi",
          headers: { Authorization: "Bearer SHOULD_NOT_LEAK" },
          apiToken: "SHOULD_NOT_LEAK_2",
        },
      },
    });
    expect(m.auditCalls).toHaveLength(1);
    const json = m.auditCalls[0]?.actionJson ?? "";
    expect(json.includes("SHOULD_NOT_LEAK")).toBe(false);
    expect(json.includes("SHOULD_NOT_LEAK_2")).toBe(false);
    expect(json.includes("[REDACTED]")).toBe(true);
  });
});

describe("ToolExecutor — approval, ordering, and consent channel", () => {
  test("approved consent calls the connector; audit shows approved", async () => {
    const m = createMocks(true);
    const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
    const action: PlannedAction = { type: "file.delete", payload: { path: HITL_TEST_TARGET_PATH } };
    const out = await exec.execute(action);
    expect(out).toEqual({ status: "ok", result: { done: true } });
    expect(m.dispatchCalls).toEqual([action]);
    expect(m.auditCalls[0]?.hitlStatus).toBe("approved");
  });

  test("not_required path calls connector without consent; audit shows not_required", async () => {
    const m = createMocks(true);
    const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
    const action: PlannedAction = { type: "filesystem.search", payload: { q: "notes" } };
    const out = await exec.execute(action);
    expect(out).toEqual({ status: "ok", result: { done: true } });
    expect(m.consentCalls).toHaveLength(0);
    expect(m.auditCalls[0]?.hitlStatus).toBe("not_required");
  });

  test("audit record is written before the connector dispatch", async () => {
    const order: string[] = [];
    const consent: ConsentChannel = {
      requestApproval(): Promise<{ approved: boolean; answerSource: "human" }> {
        return Promise.resolve({ approved: true, answerSource: "human" as const });
      },
    };
    const audit: AuditSink = {
      recordAudit(): void {
        order.push("audit");
      },
    };
    const connectors: ConnectorDispatcher = {
      dispatch(): Promise<unknown> {
        order.push("dispatch");
        return Promise.resolve(undefined);
      },
    };
    const exec = new ToolExecutor(consent, audit, connectors, undefined, NULL_EGRESS_SINK);
    await exec.execute({ type: "file.delete" });
    expect(order).toEqual(["audit", "dispatch"]);
  });

  test("ConsentDisconnectedError rejects without connector; audit records rejected with disconnect reason", async () => {
    const consent: ConsentChannel = {
      requestApproval(): Promise<{ approved: boolean; answerSource: "human" }> {
        return Promise.reject(new ConsentDisconnectedError("client disconnected"));
      },
    };
    const auditCalls: AuditRecord[] = [];
    const audit: AuditSink = {
      recordAudit(e: AuditRecord): void {
        auditCalls.push(e);
      },
    };
    let dispatched = false;
    const connectors: ConnectorDispatcher = {
      dispatch(): Promise<unknown> {
        dispatched = true;
        return Promise.resolve(undefined);
      },
    };
    const exec = new ToolExecutor(consent, audit, connectors, undefined, NULL_EGRESS_SINK);
    const action: PlannedAction = { type: "file.move", payload: { from: "a", to: "b" } };
    const out = await exec.execute(action);
    expect(out).toEqual({ status: "rejected", reason: "client disconnected" });
    expect(dispatched).toBe(false);
    expect(auditCalls).toHaveLength(1);
    expect(auditCalls[0]?.hitlStatus).toBe("rejected");
    const parsed: unknown = JSON.parse(auditCalls[0]?.actionJson ?? "{}");
    expect(parsed).toEqual(
      expect.objectContaining({
        hitlRejectReason: "client disconnected",
      }),
    );
  });

  test("non-consent errors from the consent channel propagate (no audit, no dispatch)", async () => {
    const consent: ConsentChannel = {
      requestApproval(): Promise<{ approved: boolean; answerSource: "human" }> {
        return Promise.reject(new Error("network glitch"));
      },
    };
    const auditCalls: AuditRecord[] = [];
    const audit: AuditSink = {
      recordAudit(e: AuditRecord): void {
        auditCalls.push(e);
      },
    };
    const connectors: ConnectorDispatcher = {
      dispatch(): Promise<unknown> {
        return Promise.resolve(undefined);
      },
    };
    const exec = new ToolExecutor(consent, audit, connectors, undefined, NULL_EGRESS_SINK);
    await expect(exec.execute({ type: "file.delete" })).rejects.toThrow("network glitch");
    expect(auditCalls).toHaveLength(0);
  });

  test("bindConsentChannel wires coordinator + clientId for requestApproval", async () => {
    let lastRequestId = "";
    const writers = new Map<string, ConsentSessionWriter>();
    const coordinator = new ConsentCoordinatorImpl((clientId) => writers.get(clientId));
    writers.set("c1", (n) => {
      const p = n.params as { requestId: string };
      lastRequestId = p.requestId;
    });
    const channel = bindConsentChannel(coordinator, "c1");
    const pending = channel.requestApproval("approve move?", { path: "/x" });
    expect(lastRequestId.length).toBeGreaterThan(0);
    const err = coordinator.handleRespond("c1", { requestId: lastRequestId, approved: true });
    expect(err).toBeNull();
    await expect(pending).resolves.toEqual({ approved: true, answerSource: "unknown" });
  });
});

describe("formatConsentPrompt", () => {
  test("includes type and optional payload", () => {
    expect(formatConsentPrompt({ type: "file.delete" })).toContain("file.delete");
    const withPayload = formatConsentPrompt({
      type: "file.delete",
      payload: { path: "/p" },
    });
    expect(withPayload).toContain("Details:");
    expect(withPayload).toContain("/p");
  });
});

describe("ToolExecutor.gate()", () => {
  test("gate() returns 'proceed' for non-gated action without calling consent", async () => {
    const m = createMocks(true);
    const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
    const result = await exec.gate({ type: "filesystem.search" });
    expect(result).toBe("proceed");
    expect(m.consentCalls).toHaveLength(0);
    expect(m.auditCalls[0]?.hitlStatus).toBe("not_required");
  });

  test("gate() returns 'proceed' for gated action when approved", async () => {
    const m = createMocks(true);
    const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
    const result = await exec.gate({ type: "data.delete", payload: { service: "github" } });
    expect(result).toBe("proceed");
    expect(m.consentCalls).toHaveLength(1);
    expect(m.auditCalls[0]?.hitlStatus).toBe("approved");
    expect(m.dispatchCalls).toHaveLength(0);
  });

  test("gate() returns rejected ActionResult when user declines", async () => {
    const m = createMocks(false);
    const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
    const result = await exec.gate({ type: "connector.remove", payload: { serviceId: "github" } });
    expect(result).not.toBe("proceed");
    expect((result as { status: string }).status).toBe("rejected");
    expect(m.auditCalls[0]?.hitlStatus).toBe("rejected");
    expect(m.dispatchCalls).toHaveLength(0);
  });

  test("execute() does not dispatch when gate rejects", async () => {
    const m = createMocks(false);
    const exec = new ToolExecutor(m.consent, m.audit, m.connectors, undefined, NULL_EGRESS_SINK);
    const result = await exec.execute({ type: "data.delete", payload: { service: "github" } });
    expect(result.status).toBe("rejected");
    expect(m.dispatchCalls).toHaveLength(0);
  });
});

describe("HITL_REQUIRED new entries (G2/G3)", () => {
  for (const t of ["data.delete", "connector.remove", "extension.install", "connector.addMcp"]) {
    test(`HITL_REQUIRED includes ${t}`, () => {
      expect(HITL_REQUIRED.has(t)).toBe(true);
    });
  }
});

describe("HITL_REQUIRED data.export (S2-F5)", () => {
  test("data.export is HITL-gated", () => {
    expect(HITL_REQUIRED.has("data.export")).toBe(true);
  });
});

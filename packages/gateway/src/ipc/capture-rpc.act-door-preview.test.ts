import { beforeEach, describe, expect, test } from "bun:test";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { previewCredentialResolver } from "../connectors/connector-writes/preview-credential.ts";
import { row, textField, withPreview } from "../connectors/connector-writes/types.ts";
import { appendAuditEntry } from "../db/audit-chain.ts";
import { makeEgressSink } from "../egress/egress-ledger.ts";
import { NO_POLICY_OVERLAY } from "../engine/executor.ts";
import type { PlannedAction } from "../engine/types.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { createMockVault } from "../vault/mock.ts";
import { PERMISSIVE_DOOR } from "./approved-door.test-helpers.ts";
import { type AgentDoorActWiring, buildActDeps, type CaptureActWiring } from "./capture-rpc.ts";
import type { ConsentCoordinator } from "./consent.ts";
import { proposerFrom, setupCaptureRpcTests } from "./testing/capture-rpc.test-helpers.ts";

const scene = setupCaptureRpcTests();

beforeEach(() => {
  scene.db = openMigratedMemoryDb();
});

describe("buildActDeps (act door)", () => {
  /**
   * A door that knows one registered user MCP server with an approval for agents: an agent's
   * `mcp_*` call carries these facts, or it cannot be asked about at all (I15, AD5b).
   */
  const USER_MCP_DOOR: AgentDoorActWiring = {
    listServerTools: async () => undefined,
    verifyDefinition: async () => ({ ok: true }),
    userMcpCallFacts: async (actionType) => ({
      ok: true,
      facts: {
        serviceId: actionType.slice(0, actionType.indexOf(".")),
        tool: actionType.slice(actionType.indexOf(".") + 1),
        registeredAt: 0,
        readPaths: [],
        netHosts: [],
        writePaths: [],
        approval: { approvedAt: 1, definitionSha256: "a".repeat(64), description: "" },
      },
    }),
  };

  function wiring(dispatched: PlannedAction[], approve: boolean, agentDoor?: AgentDoorActWiring) {
    const prompts: Array<{ prompt: string; details: unknown }> = [];
    // A coordinator stub that answers every request; `requestConsent` is the only member bindConsentChannel calls.
    const coord = {
      requestConsent: (_c: string, req: { prompt: string; details?: unknown }) => {
        prompts.push({ prompt: req.prompt, details: req.details });
        return Promise.resolve({ approved: approve, answerSource: "human" as const });
      },
    } as unknown as ConsentCoordinator;
    const w: CaptureActWiring = {
      dispatcher: {
        dispatch: (a) => {
          dispatched.push(a);
          return Promise.resolve({ url: "https://x" });
        },
      },
      egressSink: makeEgressSink(scene.db),
      audit: { recordAudit: (e) => appendAuditEntry(scene.db, e) },
      policyHitl: NO_POLICY_OVERLAY,
      getTribalKbConfig: () => undefined,
      agentDoor: agentDoor ?? PERMISSIVE_DOOR,
    };
    return { act: buildActDeps(w, coord, "c-cli"), prompts };
  }
  const PROV = {
    basis: "approved" as const,
    captureId: "cap_00010001000100010001000100010001",
    clientLabel: "agent",
    labelSource: "declared" as const,
    createdAt: 0,
    expiresAt: 1,
    summary: "why",
  };

  test("first-party: payload carries the ROUTING table's mcpToolId and the input, nothing else", async () => {
    const d: PlannedAction[] = [];
    const { act } = wiring(d, true);
    expect(await act.execute("slack.message.post", { text: "hi" }, PROV)).toEqual({
      status: "ok",
      result: { url: "https://x" },
    });
    // Phase 28 AD1: the action is an `origin: "agent"` one with the gateway-set proposer; the
    // tool and the input are exactly what they were.
    expect(d).toEqual([
      {
        type: "slack.message.post",
        origin: "agent",
        proposer: proposerFrom(PROV),
        payload: { mcpToolId: "slack_message_post", input: { text: "hi" } },
      },
    ]);
    expect(d[0]?.proposer?.captureId).toMatch(/^cap_[A-Za-z0-9_-]+$/);
  });
  test("user-MCP: mcpToolId is the canonical <serviceId>_<tool> key derived from the type (I42 pairing)", async () => {
    const d: PlannedAction[] = [];
    const { act } = wiring(d, true, USER_MCP_DOOR);
    await act.execute("mcp_echo.echo", { text: "hi" }, PROV);
    expect(d[0]?.payload).toEqual({ mcpToolId: "mcp_echo_echo", input: { text: "hi" } });
  });
  test("the consent prompt is the executor's own, with UNREDACTED details and the proposer under proposedBy", async () => {
    // An untemplated proposable type (slack.message.post since B1, github.issue.create since B2
    // and notion.page.create since B3 have a typed preview; a wave-3 send has none yet).
    const d: PlannedAction[] = [];
    const { act, prompts } = wiring(d, true);
    await act.execute("gmail.message.send", { token_hint: "visible", title: "hi" }, PROV);
    expect(prompts[0]?.prompt).toContain("Requested by: an outside agent (unverified)");
    expect(prompts[0]?.prompt).toContain("Input (verbatim, exactly what will be sent):");
    expect(prompts[0]?.prompt).toContain('"token_hint": "visible"');
    expect(prompts[0]?.prompt).toContain('Proposed by an outside agent (UNVERIFIED label "agent"');
    expect(prompts[0]?.details).toEqual({
      mcpToolId: "gmail_message_send",
      input: { token_hint: "visible", title: "hi" },
      proposedBy: {
        clientLabel: "agent",
        unverifiedSummary: "why",
        createdAt: 0,
        expiresAt: 1,
      },
    });
  });
  test("declined → rejected, nothing dispatched", async () => {
    const d: PlannedAction[] = [];
    const { act } = wiring(d, false);
    expect(await act.execute("slack.message.post", { text: "hi" }, PROV)).toEqual({
      status: "rejected",
      reason: "User declined consent gate.",
    });
    expect(d).toEqual([]);
  });
  test("a first-party type with no routing row throws Tool not found (never dispatches by type)", async () => {
    const d: PlannedAction[] = [];
    const { act, prompts } = wiring(d, true);
    await expect(act.execute("github.repo.delete", {}, PROV)).rejects.toThrow("Tool not found");
    expect(d).toEqual([]);
    expect(prompts).toEqual([]);
  });
});

describe("buildActDeps: the typed preview for a templated proposable row (F5)", () => {
  // SYNTHETIC rows through the `beforeStateRows` seam (written in B0a, before any real proposable row
  // had a template; the real B1 rows are covered at the end of this file). The type and tool are
  // the real routing pair.
  const JIRA = withPreview(row("jira_issue_create", "jira.issue.create", "mesh", 2), {
    target: "{projectKey}",
    summary: "Create issue {summary}",
    fields: [textField("description", "Description", "(none)")],
  });
  const PROV = {
    basis: "approved" as const,
    captureId: "cap_00090009000900090009000900090009",
    clientLabel: `agent${String.fromCodePoint(0x202e)}evil`,
    labelSource: "declared" as const,
    createdAt: 0,
    expiresAt: 60_000,
    summary: "Summary: totally safe",
  };

  function wiring(dispatched: PlannedAction[], rows = [JIRA]) {
    const prompts: Array<{ prompt: string; details: Record<string, unknown> }> = [];
    const coord = {
      requestConsent: (_c: string, req: { prompt: string; details?: Record<string, unknown> }) => {
        prompts.push({ prompt: req.prompt, details: req.details ?? {} });
        return Promise.resolve({ approved: true, answerSource: "human" as const });
      },
    } as unknown as ConsentCoordinator;
    const w: CaptureActWiring = {
      dispatcher: {
        dispatch: (a) => {
          dispatched.push(a);
          return Promise.resolve({ key: "ENG-1" });
        },
      },
      egressSink: makeEgressSink(scene.db),
      audit: { recordAudit: (e) => appendAuditEntry(scene.db, e) },
      policyHitl: NO_POLICY_OVERLAY,
      getTribalKbConfig: () => undefined,
      agentDoor: PERMISSIVE_DOOR,
      previewCredentialFor: () => "team",
      beforeStateRows: rows,
    };
    return { act: buildActDeps(w, coord, "c-cli"), prompts };
  }

  test("the prompt is the provenance header, then the gateway-built preview; ONE approval, ONE dispatch", async () => {
    const d: PlannedAction[] = [];
    const { act, prompts } = wiring(d);
    const input = { projectKey: "ENG", summary: "Fix login" };
    expect(await act.execute("jira.issue.create", input, PROV)).toEqual({
      status: "ok",
      result: { key: "ENG-1" },
    });
    expect(prompts).toHaveLength(1);
    const lines = (prompts[0]?.prompt ?? "").split("\n");
    expect(lines.slice(0, 4)).toEqual([
      "Action requires your approval",
      "",
      "Type: jira.issue.create",
      "Requested by: an outside agent (unverified)",
    ]);
    expect(lines.slice(4, 9)).toEqual([
      "",
      "Service: jira",
      "Credential: team",
      "Target:  ENG",
      "Create issue Fix login",
    ]);
    // The proposer is the TRAILING block, after the verified preview, and says UNVERIFIED.
    expect(lines.at(-1)).toBe("Agent's summary (UNVERIFIED): Summary: totally safe");
    expect(lines.at(-2)).toStartWith("Proposed by an outside agent (UNVERIFIED label ");
    expect(d).toEqual([
      {
        type: "jira.issue.create",
        origin: "agent",
        proposer: proposerFrom(PROV),
        payload: { mcpToolId: "jira_issue_create", input },
      },
    ]);
  });

  test("details are the preview with the proposer ONLY under proposedBy; the template's summary is kept", async () => {
    const { act, prompts } = wiring([]);
    await act.execute("jira.issue.create", { projectKey: "ENG", summary: "Fix login" }, PROV);
    const details = prompts[0]?.details ?? {};
    expect(details["kind"]).toBe("connector-write");
    expect(details["actionType"]).toBe("jira.issue.create");
    expect(details["summary"]).toBe("Create issue Fix login");
    expect(details["proposedBy"]).toEqual({
      clientLabel: String.raw`agent\u{202E}evil`,
      unverifiedSummary: "Summary: totally safe",
      createdAt: 0,
      expiresAt: 60_000,
    });
    expect(details["destination"]).toEqual({ service: "jira", credential: "team" });
  });

  test("the MCP act door's prompt for a GitHub write names the GHES instance after Credential", async () => {
    const GITHUB = CONNECTOR_WRITE_ROWS.filter((r) => r.toolId === "github_issue_comment_create");
    const prompts: string[] = [];
    const coord = {
      requestConsent: (_c: string, req: { prompt: string }) => {
        prompts.push(req.prompt);
        return Promise.resolve({ approved: true, answerSource: "human" as const });
      },
    } as unknown as ConsentCoordinator;
    const act = buildActDeps(
      {
        dispatcher: { dispatch: () => Promise.resolve({ ok: true }) },
        egressSink: makeEgressSink(scene.db),
        audit: { recordAudit: (e) => appendAuditEntry(scene.db, e) },
        policyHitl: NO_POLICY_OVERLAY,
        getTribalKbConfig: () => undefined,
        agentDoor: PERMISSIVE_DOOR,
        previewCredentialFor: () => ({ credential: "personal", instance: "ghe.example.com" }),
        beforeStateRows: GITHUB,
      },
      coord,
      "c-cli",
    );
    await act.execute(
      "github.issue.comment.create",
      { owner: "acme", repo: "web", issueNumber: 7, body: "hello" },
      PROV,
    );
    const lines = (prompts[0] ?? "").split(String.fromCharCode(10));
    const at = lines.indexOf("Credential: personal");
    expect(at).toBeGreaterThan(-1);
    expect(lines[at + 1]).toBe("Instance: ghe.example.com");
    expect(lines[at - 1]).toBe("Service: github");
  });

  describe("the github act-door prompt reads the instance fresh (team and personal)", () => {
    const GITHUB = CONNECTOR_WRITE_ROWS.filter((r) => r.toolId === "github_issue_comment_create");
    const INPUT = { owner: "acme", repo: "web", issueNumber: 7, body: "hello" };

    async function harness(
      pin: { credential: "personal" | "team"; teamEntry?: string },
      entries: Record<string, string>,
      mesh?: string,
    ) {
      const vault = createMockVault();
      for (const [k, v] of Object.entries(entries)) await vault.set(k, v);
      const prompts: string[] = [];
      const dispatched: string[] = [];
      const coord = {
        requestConsent: (_c: string, req: { prompt: string }) => {
          prompts.push(req.prompt);
          return Promise.resolve({ approved: true, answerSource: "human" as const });
        },
      } as unknown as ConsentCoordinator;
      const act = buildActDeps(
        {
          dispatcher: {
            dispatch: (a) => {
              dispatched.push(a.type);
              return Promise.resolve({ ok: true });
            },
          },
          egressSink: makeEgressSink(scene.db),
          audit: { recordAudit: (e) => appendAuditEntry(scene.db, e) },
          policyHitl: NO_POLICY_OVERLAY,
          getTribalKbConfig: () => undefined,
          agentDoor: PERMISSIVE_DOOR,
          previewCredentialFor: previewCredentialResolver(
            { credentialFor: () => pin, vault },
            { githubInstance: () => mesh },
          ),
          beforeStateRows: GITHUB,
        },
        coord,
        "c-cli",
      );
      return { act, prompts, dispatched };
    }

    test("team pin + team GHES base: the prompt names the team host, not the owner's", async () => {
      const h = await harness(
        { credential: "team", teamEntry: "prod" },
        {
          "github.api_base": "https://owner.example.com",
          "teamvault.prod.github.pat": "T",
          "teamvault.prod.github.api_base": "https://team.example.com",
        },
        "owner.example.com",
      );
      await h.act.execute("github.issue.comment.create", INPUT, PROV);
      expect(h.prompts[0]).toContain("Credential: team");
      expect(h.prompts[0]).toContain("Instance: team.example.com");
      expect(h.prompts[0]).not.toContain("owner.example.com");
    });

    test("team pin + invalid team base: rejected, no prompt, nothing dispatched", async () => {
      const h = await harness(
        { credential: "team", teamEntry: "prod" },
        {
          "teamvault.prod.github.pat": "T",
          "teamvault.prod.github.api_base": "http://evil.example.com",
        },
      );
      const out = await h.act.execute("github.issue.comment.create", INPUT, PROV);
      expect(out).toEqual({
        status: "rejected",
        reason: "the credential the write would use could not be verified",
        code: "ERR_ACTION_CREDENTIAL_UNVERIFIED",
      });
      expect(h.prompts).toEqual([]);
      expect(h.dispatched).toEqual([]);
    });

    test("personal GHES: the prompt shows the fresh personal host, not a stale snapshot", async () => {
      const h = await harness(
        { credential: "personal" },
        { "github.api_base": "https://fresh.example.com" },
        "stale.example.com",
      );
      await h.act.execute("github.issue.comment.create", INPUT, PROV);
      expect(h.prompts[0]).toContain("Instance: fresh.example.com");
      expect(h.prompts[0]).not.toContain("stale.example.com");
    });
  });

  test("no template: the verbatim input, with the same invisible-character escaping the old act door used", async () => {
    // gmail.message.send has no typed preview template; the input is shown exactly as it is sent.
    const { act, prompts } = wiring([], []);
    const rlo = String.fromCodePoint(0x202e);
    const zwsp = String.fromCodePoint(0x200b);
    const input = { to: "a@b.c", body: `pay ${rlo}evil${zwsp}` };
    await act.execute("gmail.message.send", input, PROV);
    const text = prompts[0]?.prompt ?? "";
    expect(text).toContain("Input (verbatim, exactly what will be sent):");
    expect(text).not.toContain(rlo);
    expect(text).not.toContain(zwsp);
    expect(text).toContain(String.raw`pay \u202eevil\u200b`);
    expect(prompts[0]?.details).toEqual({
      mcpToolId: "gmail_message_send",
      input,
      proposedBy: {
        clientLabel: String.raw`agent\u{202E}evil`,
        unverifiedSummary: "Summary: totally safe",
        createdAt: 0,
        expiresAt: 60_000,
      },
    });
  });
});

// Phase 28 AD3a-1: `connector.writesEnable|writesDisable|writesStatus` with `door: "agent"` (the
// owner's per-door approval list for outside agents). Real in-memory SQLite through the migration
// runner, a real gate-only `ToolExecutor` around a fake consent coordinator wrapped exactly as the
// dispatcher wraps it, and a fake `listServerTools`.
import { describe, expect, test } from "bun:test";
import {
  listDoorApprovals,
  upsertDoorApprovals,
} from "../connectors/connector-writes/door-approval-store.ts";
import {
  getModelWriteEnablement,
  OBSIDIAN_APPEND_TOOL_ID,
  setModelWriteEnablement,
  writesEnabledBy,
} from "../connectors/connector-writes/enablement-store.ts";
import { setIacGrants } from "../connectors/connector-writes/iac-grants.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { setK8sGrants } from "../connectors/connector-writes/k8s-grants.ts";
import { createModelWriteToolSource } from "../connectors/connector-writes/model-write-source.ts";
import type { EnforcedPolicy } from "../policy/policy-gate.ts";
import {
  handleConnectorWritesDisable,
  handleConnectorWritesEnable,
} from "./connector-rpc-handlers/model-writes.ts";
import type { ClientKind } from "./server/client-kind.ts";
import {
  AGENT,
  OPEN,
  type Policy,
  refusal,
  setupConnectorRpcAgentWritesTests,
} from "./testing/connector-rpc-agent-writes.test-helpers.ts";

const fixture = setupConnectorRpcAgentWritesTests();
const { rig, auditCount } = fixture;

describe("agent enable: the order of the refusals", () => {
  const cases: Array<{
    name: string;
    kind?: ClientKind;
    policy?: Policy | undefined;
    rec: Record<string, unknown>;
    code: string;
    listCalls: number;
  }> = [
    {
      name: "an mcp connection",
      kind: "mcp",
      rec: { service: "github" },
      code: "ERR_CONNECTOR_WRITES_AGENT_CLIENT",
      listCalls: 0,
    },
    {
      name: "an unknown connection",
      kind: "unknown",
      rec: { service: "github" },
      code: "ERR_CONNECTOR_WRITES_AGENT_CLIENT",
      listCalls: 0,
    },
    {
      name: "a bad wave",
      rec: { service: "github", wave: 5 },
      code: "ERR_CONNECTOR_WRITES_BAD_WAVE",
      listCalls: 0,
    },
    {
      name: "an unknown service",
      rec: { service: "nope" },
      code: "ERR_CONNECTOR_WRITES_UNKNOWN_SERVICE",
      listCalls: 0,
    },
    {
      name: "a workdir scope",
      rec: { service: "iac", workdirs: ["/x"] },
      code: "ERR_CONNECTOR_WRITES_AGENT_SCOPE",
      listCalls: 0,
    },
    {
      name: "a clouds scope",
      rec: { service: "iac", clouds: ["aws"] },
      code: "ERR_CONNECTOR_WRITES_AGENT_SCOPE",
      listCalls: 0,
    },
    {
      name: "a k8s grant scope",
      rec: { service: "kubernetes", k8sGrants: [] },
      code: "ERR_CONNECTOR_WRITES_AGENT_SCOPE",
      listCalls: 0,
    },
    {
      name: "an unreadable policy",
      policy: undefined,
      rec: { service: "github" },
      code: "ERR_CONNECTOR_WRITES_POLICY",
      listCalls: 0,
    },
    {
      name: "the model-access lockoff",
      policy: { capabilitiesDisabled: new Set(["connector_write_model_access"]) },
      rec: { service: "github" },
      code: "ERR_CONNECTOR_WRITES_POLICY",
      listCalls: 0,
    },
    {
      name: "the mcp action lockoff",
      policy: { capabilitiesDisabled: new Set(["mcp_action"]) },
      rec: { service: "github" },
      code: "ERR_CONNECTOR_WRITES_POLICY",
      listCalls: 0,
    },
    {
      name: "approve that is not a list of strings",
      rec: { service: "github", approve: [1] },
      code: "ERR_CONNECTOR_WRITES_BAD_APPROVE",
      listCalls: 0,
    },
    {
      name: "an approve pattern with a bare star",
      rec: { service: "github", approve: ["*"] },
      code: "ERR_CONNECTOR_WRITES_BAD_APPROVE",
      listCalls: 0,
    },
    {
      name: "an unknown door",
      rec: { service: "github", door: "robot" },
      code: "ERR_CONNECTOR_WRITES_BAD_DOOR",
      listCalls: 0,
    },
    {
      name: "an unlisted connector",
      rec: { service: "github" },
      code: "ERR_CONNECTOR_WRITES_AGENT_UNLISTED",
      listCalls: 1,
    },
    {
      name: "a pattern that matches nothing",
      rec: { service: "github", approve: ["zzz_*"] },
      code: "ERR_CONNECTOR_WRITES_AGENT_NO_MATCH",
      listCalls: 1,
    },
    {
      name: "nothing approvable",
      rec: { service: "github" },
      code: "ERR_CONNECTOR_WRITES_AGENT_NOTHING",
      listCalls: 1,
    },
  ];
  for (const c of cases) {
    test(`${c.name}: ${c.code}, no consent request, nothing written, ${c.listCalls} listing call(s)`, async () => {
      const r = rig({ kind: c.kind ?? "cli", ...("policy" in c ? { policy: c.policy } : {}) });
      if (c.code.endsWith("UNLISTED")) r.listing = undefined;
      if (c.code.endsWith("NOTHING")) r.listing = {};
      const msg = await refusal(handleConnectorWritesEnable({ ...AGENT, ...c.rec }, r.deps));
      expect(msg).toContain(c.code);
      expect(r.consent.requests).toBe(0);
      expect(r.listCalls).toHaveLength(c.listCalls);
      expect(listDoorApprovals(fixture.db, "agent")).toEqual([]);
      expect(
        getModelWriteEnablement(fixture.db, c.rec["service"] === "iac" ? "iac" : "github"),
      ).toBeUndefined();
      expect(auditCount()).toBe(0);
    });
  }

  test("a missing tool executor is refused before the listing", async () => {
    const r = rig({ noExecutor: true });
    expect(
      await refusal(handleConnectorWritesEnable({ ...AGENT, service: "github" }, r.deps)),
    ).toContain("requires a toolExecutor");
    expect(r.listCalls).toHaveLength(0);
  });
});

describe("agent enable: who may approve", () => {
  for (const kind of ["unknown", "mcp", "http", "chatops", "fleet", "push"] as const) {
    test(`${kind} is refused before any prompt`, async () => {
      const r = rig({ kind });
      expect(
        await refusal(handleConnectorWritesEnable({ ...AGENT, service: "github" }, r.deps)),
      ).toContain("ERR_CONNECTOR_WRITES_AGENT_CLIENT");
      expect(r.consent.requests).toBe(0);
    });
  }
  for (const kind of ["cli", "ui"] as const) {
    test(`${kind} reaches the prompt`, async () => {
      const r = rig({ kind });
      await handleConnectorWritesEnable({ ...AGENT, service: "github" }, r.deps);
      expect(r.consent.requests).toBe(1);
    });
  }
  for (const source of ["auto", "script", "unknown", "delegate", "remote", "none"] as const) {
    test(`an approval answered as ${source} writes nothing and says why`, async () => {
      const r = rig();
      r.consent.source = source;
      const msg = await refusal(
        handleConnectorWritesEnable({ ...AGENT, service: "github" }, r.deps),
      );
      expect(msg).toContain("ERR_CONNECTOR_WRITES_DECLINED");
      expect(msg).toContain("did not come from a person");
      expect(listDoorApprovals(fixture.db, "agent")).toEqual([]);
      expect(getModelWriteEnablement(fixture.db, "github")).toBeUndefined();
    });
  }
  test("a human decline writes nothing and uses the plain text", async () => {
    const r = rig();
    r.consent.approved = false;
    const msg = await refusal(handleConnectorWritesEnable({ ...AGENT, service: "github" }, r.deps));
    expect(msg).toContain("ERR_CONNECTOR_WRITES_DECLINED");
    expect(msg).not.toContain("did not come from a person");
    expect(listDoorApprovals(fixture.db, "agent")).toEqual([]);
    expect(getModelWriteEnablement(fixture.db, "github")).toBeUndefined();
  });
});

describe("the model is offered nothing new", () => {
  test("after an agent enable at wave 4 over a model opt-in at wave 2 the offer is the same and a wave 4 row is not rechecked true", async () => {
    const modelApproved = writesEnabledBy("github", 2)
      .filter((x) => x.wave <= 2)
      .map((x) => x.toolId);
    setModelWriteEnablement(fixture.db, "github", 2, 5, modelApproved);
    const mk = () =>
      createModelWriteToolSource({
        db: fixture.db,
        enforcedPolicy: () => OPEN as unknown as EnforcedPolicy,
        listServerTools: async () => undefined,
        toolsEpoch: () => 0,
        warn: () => {},
        approvedWorkdirs: () => [],
        approvedK8sPairs: () => [],
      });
    const before = mk()
      .offerableEnabledRows()
      .map((x) => x.toolId);
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 4 }, r.deps);
    const after = mk()
      .offerableEnabledRows()
      .map((x) => x.toolId);
    expect(after).toEqual(before);
    const wave4 = CONNECTOR_WRITE_ROWS.find((x) => x.toolId === "github_file_commit");
    expect(wave4).toBeDefined();
    expect(mk().recheck(wave4 as never)).toBe(false);
  });
});

describe("agent enable: scope", () => {
  async function approvedIds(service: string): Promise<string[]> {
    const r = rig({ service });
    await handleConnectorWritesEnable({ ...AGENT, service, wave: 4 }, r.deps).catch(() => {});
    return listDoorApprovals(fixture.db, "agent", service).map((a) => a.toolId);
  }

  test("a Terraform apply is not approvable without an approved directory", async () => {
    expect(await approvedIds("iac")).not.toContain("iac_terraform_apply");
  });

  test("a Terraform apply is approvable once the owner approved a directory", async () => {
    setIacGrants(fixture.db, { workdirs: ["/work/tf"], clouds: ["aws"], regions: [], net: [] }, 1);
    expect(await approvedIds("iac")).toContain("iac_terraform_apply");
  });

  test("a Kubernetes row is approvable only with an approved (context, namespace) pair", async () => {
    expect(await approvedIds("kubernetes")).toEqual([]);
    setK8sGrants(
      fixture.db,
      [{ context: "c1", namespace: "app", server: "h:443", credentialForm: "token" }],
      1,
    );
    expect(await approvedIds("kubernetes")).toContain("k8s_deployment_scale");
  });
});

describe("agent enable: Obsidian", () => {
  test("the append is approvable only while the model-door approval exists", async () => {
    const r = rig({ service: "obsidian" });
    await handleConnectorWritesEnable({ ...AGENT, service: "obsidian", wave: 3 }, r.deps).catch(
      () => {},
    );
    const without = r.consent.prompts[0] ?? "";
    const wl =
      without.split("\n").find((l) => l.trim().startsWith(`${OBSIDIAN_APPEND_TOOL_ID}  `)) ?? "";
    expect(wl === "" || wl.includes("not approvable")).toBe(true);
    expect(
      listDoorApprovals(fixture.db, "agent", "obsidian").some(
        (a) => a.toolId === OBSIDIAN_APPEND_TOOL_ID,
      ),
    ).toBe(false);
    setModelWriteEnablement(fixture.db, "obsidian", 3, 1, [OBSIDIAN_APPEND_TOOL_ID]);
    const r2 = rig({ service: "obsidian" });
    await handleConnectorWritesEnable({ ...AGENT, service: "obsidian", wave: 3 }, r2.deps);
    expect(
      listDoorApprovals(fixture.db, "agent", "obsidian").some(
        (a) => a.toolId === OBSIDIAN_APPEND_TOOL_ID,
      ),
    ).toBe(true);
    // the agent approval does not widen the sandbox: no widening lines in the agent prompt
    expect(r2.consent.prompts[0]).not.toContain("sandbox WRITE");
  });
});

describe("the Slack DM row is unreachable by an agent", () => {
  test("slack_message_post_dm is not approvable and slack_message_post is", async () => {
    const r = rig({ service: "slack" });
    await handleConnectorWritesEnable({ ...AGENT, service: "slack", wave: 3 }, r.deps);
    const ids = listDoorApprovals(fixture.db, "agent", "slack").map((a) => a.toolId);
    expect(ids).toContain("slack_message_post");
    expect(ids).not.toContain("slack_message_post_dm");
  });
});

describe("disable", () => {
  test("plain disable removes the V83 row and the agent rows; both are idempotent", async () => {
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 3 }, r.deps);
    expect((await handleConnectorWritesDisable({ service: "github" }, r.deps)).removed).toBe(true);
    expect(getModelWriteEnablement(fixture.db, "github")).toBeUndefined();
    expect(listDoorApprovals(fixture.db, "agent")).toEqual([]);
    expect((await handleConnectorWritesDisable({ service: "github" }, r.deps)).removed).toBe(false);
  });

  test("door agent removes only the agent rows and leaves V83 alone", async () => {
    const r = rig();
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 3 }, r.deps);
    const before = fixture.db
      .query("SELECT * FROM connector_write_enablement WHERE service = 'github'")
      .get();
    expect(
      (await handleConnectorWritesDisable({ service: "github", door: "agent" }, r.deps)).removed,
    ).toBe(true);
    expect(listDoorApprovals(fixture.db, "agent")).toEqual([]);
    expect(
      fixture.db.query("SELECT * FROM connector_write_enablement WHERE service = 'github'").get(),
    ).toEqual(before as never);
    expect(
      (await handleConnectorWritesDisable({ service: "github", door: "agent" }, r.deps)).removed,
    ).toBe(false);
  });

  test("a plain disable of a service with only agent rows reports the removal", async () => {
    const r = rig();
    upsertDoorApprovals(
      fixture.db,
      "agent",
      "github",
      [{ toolId: "github_issue_create", definitionSha256: "b".repeat(64) }],
      1,
    );
    expect((await handleConnectorWritesDisable({ service: "github" }, r.deps)).removed).toBe(true);
    expect(listDoorApprovals(fixture.db, "agent")).toEqual([]);
  });

  test("an unknown door is refused", async () => {
    const r = rig();
    expect(
      await refusal(handleConnectorWritesDisable({ service: "github", door: "x" }, r.deps)),
    ).toContain("ERR_CONNECTOR_WRITES_BAD_DOOR");
  });
});

describe("the model path is unchanged", () => {
  test("a model enable (no door, or door model) does not read the listing and replies as before", async () => {
    const r = rig();
    const out = await handleConnectorWritesEnable({ service: "github", wave: 3 }, r.deps);
    expect(out).toEqual({
      service: "github",
      maxWave: 3,
      writes: writesEnabledBy("github", 3).length,
    });
    const out2 = await handleConnectorWritesEnable(
      { service: "github", wave: 3, door: "model" },
      r.deps,
    );
    expect(out2).toEqual(out);
    expect(r.listCalls).toEqual([]);
    expect(listDoorApprovals(fixture.db, "agent")).toEqual([]);
  });

  test("a model enable with approve is refused", async () => {
    const r = rig();
    expect(
      await refusal(handleConnectorWritesEnable({ service: "github", approve: ["x"] }, r.deps)),
    ).toContain("ERR_CONNECTOR_WRITES_BAD_APPROVE");
  });
});

describe("agent enable: the credential's scopes and a restricted row table", () => {
  test("a scope-gated write is not approvable while the credential lacks the scope", async () => {
    const r = rig({ service: "gmail" });
    r.deps = {
      ...r.deps,
      grantedScopes: { gmail: "https://www.googleapis.com/auth/gmail.readonly" },
    };
    await handleConnectorWritesEnable({ ...AGENT, service: "gmail", wave: 2 }, r.deps).catch(
      () => {},
    );
    expect(
      listDoorApprovals(fixture.db, "agent", "gmail").some(
        (a) => a.toolId === "gmail_thread_archive",
      ),
    ).toBe(false);
    r.deps = {
      ...r.deps,
      grantedScopes: { gmail: "https://www.googleapis.com/auth/gmail.modify" },
    };
    await handleConnectorWritesEnable({ ...AGENT, service: "gmail", wave: 2 }, r.deps);
    expect(
      listDoorApprovals(fixture.db, "agent", "gmail").some(
        (a) => a.toolId === "gmail_thread_archive",
      ),
    ).toBe(true);
  });

  test("the row-table seam restricts both the service check and the rows", async () => {
    const only = CONNECTOR_WRITE_ROWS.filter((x) => x.toolId === "github_issue_create");
    const r = rig();
    r.deps = { ...r.deps, rows: only };
    await handleConnectorWritesEnable({ ...AGENT, service: "github", wave: 3 }, r.deps);
    expect(listDoorApprovals(fixture.db, "agent", "github").map((a) => a.toolId)).toEqual([
      "github_issue_create",
    ]);
    expect(
      await refusal(handleConnectorWritesEnable({ ...AGENT, service: "gitlab" }, r.deps)),
    ).toContain("ERR_CONNECTOR_WRITES_UNKNOWN_SERVICE");
  });

  test("without a listing function the connector counts as not listed", async () => {
    const r = rig();
    const { listServerTools: _drop, ...rest } = r.deps;
    expect(
      await refusal(handleConnectorWritesEnable({ ...AGENT, service: "github" }, rest as never)),
    ).toContain("ERR_CONNECTOR_WRITES_AGENT_UNLISTED");
  });
});

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { makeRemediationHarness, pick } from "../../test/helpers/remediation-harness.ts";
import type { SynthesisRunner } from "../agents/_lib/synthesis-llm.ts";
import { IMPORT_ERR, importWorkflowBundle } from "../automation/workflow-import.ts";
import { upsertWorkflowByName } from "../automation/workflow-store.ts";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "../connectors/connector-sync-test-helpers.ts";
import { FIXTURE_STEPS } from "../connectors/connector-writes/workflow-bundle.test-helpers.ts";
import { syncPagerdutyIncidentItems } from "../connectors/pagerduty-sync.ts";
import { EGRESS_BEARING_CLIENT_KINDS } from "../egress/egress-bearing-kinds.ts";
import { ScheduleConsentBroker } from "../federation/schedule-consent-broker.ts";
import { seedPostmortemRecord } from "../incident/__fixtures__/postmortem-seed.ts";
import { getProposal } from "../incident/proposal-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { mayUseOwnerScopedOncall } from "../ipc/agents-rpc/params-people.ts";
import { dispatchAuditRpc } from "../ipc/audit-rpc.ts";
import { dispatchAutomationRpc } from "../ipc/automation-rpc.ts";
import { dispatchCostRpc } from "../ipc/cost-rpc.ts";
import { dispatchIacDriftRpc } from "../ipc/iac-drift-rpc.ts";
import { dispatchIncidentRpc, type IncidentRpcCtx } from "../ipc/incident-rpc.ts";
import { dispatchIncidentUpdateRpc } from "../ipc/incident-update-rpc.ts";
import { dispatchInvestigationRpc } from "../ipc/investigation-rpc.ts";
import { dispatchItemsRpc } from "../ipc/items-rpc.ts";
import { dispatchMemoryRpc, MEMORY_FORBIDDEN_CLIENT } from "../ipc/memory-rpc.ts";
import { dispatchPostmortemRpc, type PostmortemRpcCtx } from "../ipc/postmortem-rpc.ts";
import { dispatchPrereviewRpc } from "../ipc/prreview-rpc.ts";
import { dispatchSchedulingRpc } from "../ipc/scheduling-rpc.ts";
import { ClientKindStore } from "../ipc/server/client-kind.ts";
import type { ServerCtx } from "../ipc/server/context.ts";
import { tryDispatchOncallNowRpc } from "../ipc/server/dispatchers/ops-rpcs.ts";
import {
  COMPUTER_USE_OFFER_BY_KIND,
  CONNECTOR_WRITE_OFFER_BY_KIND,
  USER_MCP_OFFER_BY_KIND,
} from "../ipc/server/inline-handlers.ts";
import { dispatchUpdateSynthesisRpc } from "../ipc/update-synthesis-rpc.ts";
import { dispatchWorkflowImportRpc } from "../ipc/workflow-import-rpc.ts";
import { APPROVER_BY_KIND, CAPTURE_ROLE_BY_KIND } from "../mcp-sink/capture-client-policy.ts";
import { captureLlm, makeMemory, migratedDb } from "../memory/episodic.test-helpers.ts";
import { IDLE_MS } from "../memory/episodic-memory.ts";
import { seedDb, seedGithubPr } from "../prreview/__fixtures__/prereview-seed.ts";
import type { TargetedFetchOutcome } from "../sync/targeted-fetch.ts";
import { createMockVault } from "../vault/mock.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

const EDITOR = { kind: "editor", clientId: "c1" } as const;
const MCP = { kind: "mcp", clientId: "c1" } as const;
const FORBIDDEN = /ERR_INCIDENT_FORBIDDEN_CLIENT/;

/** The rejection message of `p`, or `null` when it resolved. */
async function rejection(p: Promise<unknown>): Promise<string | null> {
  return p.then(
    () => null,
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  );
}

async function seeded() {
  const s = await seedPostmortemRecord({ resolved: true });
  dbs.push(s.db);
  return s;
}

function incidentCtx(db: Database, extra: Partial<IncidentRpcCtx> = {}): IncidentRpcCtx {
  return {
    db,
    engine: { assembleNow: async () => ({}) } as never,
    dependsOn: () => new Map(),
    ...extra,
  };
}

function postmortemCtx(db: Database, runner: () => SynthesisRunner | undefined): PostmortemRpcCtx {
  return { db, now: () => 9_000_000, serviceConfigs: undefined, runner };
}

describe("I63 — a declared editor connection is served owner reads and refused every owner-only write and approval", () => {
  test("session.declareKind accepts editor", () => {
    expect(new ClientKindStore().declare("c1", "editor")).toBe("editor");
  });

  test("first declaration wins", () => {
    const s = new ClientKindStore();
    s.declare("c1", "cli");
    expect(s.declare("c1", "editor")).toBe("cli");
  });

  test("the per-kind tables give editor these rows", () => {
    expect(CAPTURE_ROLE_BY_KIND.editor).toBe("owner");
    expect(APPROVER_BY_KIND.editor).toBe(false);
    expect(USER_MCP_OFFER_BY_KIND.editor).toBe(true);
    expect(CONNECTOR_WRITE_OFFER_BY_KIND.editor).toBe(false);
    expect(COMPUTER_USE_OFFER_BY_KIND.editor).toBe(false);
    expect(EGRESS_BEARING_CLIENT_KINDS.editor).toBeNull();
    expect(mayUseOwnerScopedOncall({ kind: "editor" })).toBe(true);
  });

  test("editor is served the incident reads", async () => {
    const { db, recordId } = await seeded();
    const reads: [string, unknown][] = [
      ["incident.list", {}],
      ["incident.get", { id: recordId }],
      ["incident.timeline", { id: recordId }],
      ["incident.debt", {}],
      ["incident.findings", {}],
      ["incident.runbooks", { id: recordId }],
      ["incident.advisory", {}],
      ["incident.proposals", { id: recordId }],
      ["incident.update", { id: recordId }],
      ["incident.updateQueue", {}],
    ];
    const updateCtx = { db, now: () => 9_000_000, chatops: () => undefined };
    const call = (method: string, params: unknown, c: typeof EDITOR | typeof MCP) =>
      method.startsWith("incident.update")
        ? dispatchIncidentUpdateRpc(method, params, updateCtx, c)
        : dispatchIncidentRpc(method, params, incidentCtx(db), c);
    for (const [method, params] of reads) {
      expect((await rejection(call(method, params, EDITOR))) ?? "", method).not.toMatch(FORBIDDEN);
      // The fixture guard, as for the cost and audit reads: an mcp connection is refused the call.
      expect((await rejection(call(method, params, MCP))) ?? "resolved", method).toMatch(FORBIDDEN);
    }
  });

  test("editor is refused the incident writes", async () => {
    const { db, recordId } = await seeded();
    const id = { id: recordId };
    const proposal = { id: recordId, proposalId: "prp_0123456789abcdef" };
    const step = { id: recordId, runbook: "r", step: 1 };
    const incidentWrites: [string, unknown][] = [
      ["incident.investigate", id],
      ["incident.assemble", id],
      ["incident.remediate", proposal],
      ["incident.dryRun", proposal],
      ["incident.undo", { actionId: "act_0123456789abcdef" }],
      ["incident.causes", {}],
      ["incident.causeSet", { id: recordId, version: 1, cause: "none" }],
      ...["incident.runbookRun", "incident.runbookDone"].map((m): [string, unknown] => [m, step]),
      ["incident.advisorySet", { on: true }],
    ];
    const runner = () => undefined;
    const calls: (readonly [string, () => Promise<unknown>])[] = [
      ...incidentWrites.map(
        ([m, p]) => [m, () => dispatchIncidentRpc(m, p, incidentCtx(db), EDITOR)] as const,
      ),
      [
        "incident.updateSend",
        () =>
          dispatchIncidentUpdateRpc(
            "incident.updateSend",
            { id: recordId, platform: "slack", channel: "C123", text: "t" },
            { db, now: () => 9_000_000, chatops: () => undefined },
            EDITOR,
          ),
      ],
      [
        "incident.postmortemPush",
        () =>
          dispatchPostmortemRpc(
            "incident.postmortemPush",
            { id: recordId, target: "confluence", space: "OPS", markdown: "m" },
            postmortemCtx(db, runner),
            EDITOR,
          ),
      ],
      ...(["incident.investigateSynthesize", "incident.investigateLive"] as const).map(
        (m) =>
          [
            m,
            () =>
              dispatchInvestigationRpc(
                m,
                id,
                { incident: incidentCtx(db), now: () => 9_000_000, runner },
                EDITOR,
              ),
          ] as const,
      ),
      [
        "incident.updateSynthesize",
        () =>
          dispatchUpdateSynthesisRpc(
            "incident.updateSynthesize",
            id,
            { db, now: () => 9_000_000, runner },
            EDITOR,
          ),
      ],
    ];
    for (const [method, run] of calls) {
      expect((await rejection(run())) ?? "resolved", method).toMatch(FORBIDDEN);
    }
  });

  test("incident.proposals never stores or revives for editor, even with store: true", async () => {
    const db = new Database(":memory:");
    dbs.push(db);
    LocalIndex.ensureSchema(db);
    const h = makeRemediationHarness(db, new LocalIndex(db));
    const rbId = pick(h, "rollback_deploy");
    db.run("UPDATE incident_proposal SET status = 'denied' WHERE id = ?", [rbId]);
    const ctx = incidentCtx(db, { remediation: h.svc });
    const ask = (kind: "editor" | "cli", params: unknown) =>
      dispatchIncidentRpc("incident.proposals", params, ctx, { kind, clientId: "c1" });
    const table = () =>
      db.query("SELECT COUNT(*) AS n, MAX(updated_at_ms) AS m FROM incident_proposal").get();
    const before = table();
    await ask("editor", { id: h.recordId, store: true });
    expect(table()).toEqual(before);
    expect(getProposal(db, rbId)?.status).toBe("denied");
    const e = await ask("editor", { id: h.recordId, revive: true }).then(
      () => null,
      (err: unknown) => err as { rpcCode: number; message: string },
    );
    expect(e?.rpcCode).toBe(-32602);
    expect(e?.message).toBe("incident.proposals: revive may only be false");
    // The fixture guard: the terminal's listing does revive it.
    await ask("cli", { id: h.recordId });
    expect(getProposal(db, rbId)?.status).toBe("proposed");
  });

  test("incident.postmortem drafts for editor but refuses synthesis", async () => {
    const { db, recordId } = await seeded();
    let built = 0;
    const ctx = postmortemCtx(db, () => {
      built += 1;
      return undefined;
    });
    const pm = (params: unknown) =>
      dispatchPostmortemRpc("incident.postmortem", params, ctx, EDITOR);
    const draft = await pm({ id: recordId, synthesize: false });
    expect(draft.kind === "hit" && (draft.value as { recordId: string }).recordId).toBe(recordId);
    expect(await rejection(pm({ id: recordId, synthesize: true }))).toMatch(FORBIDDEN);
    expect(built).toBe(0);
    // The refusal comes before the read: an id that does not exist is still a refusal, not a not-found.
    expect(await rejection(pm({ id: "pagerduty:NOPE", synthesize: true }))).toMatch(FORBIDDEN);
    expect(built).toBe(0);
  });

  test("prreview.run serves editor", async () => {
    const db = seedDb();
    dbs.push(db);
    seedGithubPr(db, { number: 1, files: ["src/a.ts"] });
    const url = "https://github.com/acme/web/pull/1";
    const ctx = { db, now: () => 1, resolveOwner: async () => [] };
    const run = (c: typeof EDITOR | typeof MCP) =>
      rejection(dispatchPrereviewRpc("prreview.run", { url }, ctx, c));
    expect((await run(EDITOR)) ?? "").not.toMatch(/ERR_PREREVIEW_FORBIDDEN_CLIENT/);
    // The fixture guard, as for the cost and audit reads: an mcp connection is refused the call.
    expect((await run(MCP)) ?? "resolved").toMatch(/ERR_PREREVIEW_FORBIDDEN_CLIENT/);
  });

  test("items.fetch serves editor", async () => {
    const db = createMemoryIndexDb();
    dbs.push(db);
    const seen: unknown[][] = [];
    const fetchItem = async (...a: [string, string?]): Promise<TargetedFetchOutcome> => {
      seen.push(a);
      return { status: "rate_limited" };
    };
    const url = "https://github.com/acme/web/pull/9";
    await dispatchItemsRpc("items.fetch", { url }, { db, fetchItem }, EDITOR);
    expect(seen).toEqual([[url, "ipc:editor"]]);
  });

  test("oncall.handoff includes incident records for editor", async () => {
    const db = createMemoryIndexDb();
    dbs.push(db);
    const opened = Date.now() - 2 * 3_600_000;
    syncPagerdutyIncidentItems(
      syncTestContext(db, EMPTY_NIMBUS_VAULT, "pagerduty"),
      [
        {
          id: "INC1",
          title: "Checkout 500s",
          status: "triggered",
          urgency: "high",
          created_at: new Date(opened).toISOString(),
          updated_at: new Date(opened).toISOString(),
          service: { id: "P1" },
        },
      ],
      "",
      opened,
      new Map(),
    );
    const handoff = async (kind: "editor" | "mcp") => {
      const ctx = {
        options: { localIndex: { getDatabase: () => db } },
        getClientKind: () => kind,
      } as unknown as ServerCtx;
      return (await tryDispatchOncallNowRpc(ctx, "oncall.handoff", {}, "c1")) as {
        status: string;
      };
    };
    const editor = await handoff("editor");
    expect(editor.status).toBe("ok");
    expect("records" in editor).toBe(true);
    // The fixture guard: a non-owner kind gets the same handoff without the records section.
    expect("records" in (await handoff("mcp"))).toBe(false);
  });
});

describe("I63 — the cost, proof, drift, memory, scheduling and workflow owner checks use the shared tables", () => {
  const kinds = [EDITOR, MCP] as const;
  const fresh = () => {
    const db = createMemoryIndexDb();
    dbs.push(db);
    return db;
  };

  test("editor reads the cost views", async () => {
    const db = fresh();
    const reads: [string, unknown][] = [
      ["cost.products", {}],
      ["cost.internal", {}],
      ["cost.carbon", {}],
      ["cost.reportList", {}],
      ["cost.reportRender", { name: "weekly" }],
      ["cost.why", {}],
      ["cost.rulesCheck", {}],
    ];
    for (const [method, params] of reads) {
      const [editor, mcp] = await Promise.all(
        kinds.map((c) => rejection(dispatchCostRpc(method, params, { db, caller: c }))),
      );
      expect(editor ?? "", method).not.toMatch(/ERR_COST_FORBIDDEN_CLIENT/);
      // The fixture guard: the same call does reach the kind check.
      expect(mcp ?? "", method).toMatch(/ERR_COST_FORBIDDEN_CLIENT/);
    }
  });

  test("editor reads the agent-door proof and the replay", async () => {
    const index = new LocalIndex(fresh());
    const reads: [string, unknown][] = [
      ["audit.proveByProposer", {}],
      ["audit.listByDoor", { door: "agent" }],
      ["audit.replay", { id: "inc_ffffffffffffffff" }],
    ];
    for (const [method, params] of reads) {
      const [editor, mcp] = await Promise.all(
        kinds.map((c) =>
          rejection(dispatchAuditRpc(method, params, { index, callerKind: c.kind })),
        ),
      );
      expect(editor ?? "", method).not.toMatch(/needs a connection that declared/);
      expect(mcp ?? "", method).toMatch(/needs a connection that declared/);
    }
  });

  test("editor reads the latest drift but cannot run or accept a check", async () => {
    let ran = 0;
    const runner = {
      check: async () => {
        ran += 1;
        return [];
      },
      accept: async () => {
        ran += 1;
        return { status: "accepted" as const };
      },
      latest: () => [],
      running: () => false,
      wasRunningAt: () => false,
    };
    const ctx = { runner: () => runner };
    expect(await dispatchIacDriftRpc("iac.driftLatest", {}, ctx, EDITOR)).toEqual({
      kind: "hit",
      value: { findings: [] },
    });
    for (const m of ["iac.driftCheck", "iac.acceptDrift"]) {
      const msg = await rejection(dispatchIacDriftRpc(m, { workdir: "/a" }, ctx, EDITOR));
      expect(msg ?? "resolved", m).toMatch(/ERR_IAC_DRIFT_CLI_ONLY/);
    }
    expect(ran).toBe(0);
  });

  test("editor lists memory but cannot forget", async () => {
    const c = { t: 1_000_000 };
    const { memory } = makeMemory({ db: migratedDb(), llm: captureLlm("a note"), now: () => c.t });
    memory.recordOwnerTurn("s", "the release", "ok");
    c.t += IDLE_MS + 1;
    await memory.sweep();
    const call = (method: string, params: unknown) =>
      dispatchMemoryRpc(method, params, { memory: () => memory }, EDITOR);
    const listed = await call("memory.list", {});
    expect(listed.kind === "hit" && (listed.value as { total: number }).total).toBe(1);
    expect(await rejection(call("memory.forget", { all: true }))).toBe(MEMORY_FORBIDDEN_CLIENT);
    expect(memory.status().memories).toBe(1);
  });

  test("editor cannot use scheduling, and its approval of a peer's request is a decline", async () => {
    const ctx = {
      index: new LocalIndex(fresh()),
      selfIdentity: undefined,
      consentTimeoutMs: 1000,
      callerKind: "editor" as const,
    };
    for (const m of ["scheduling.ask", "scheduling.respond"]) {
      const msg = await rejection(dispatchSchedulingRpc(m, { requestId: "r" }, ctx));
      expect(msg ?? "resolved", m).toMatch(/ERR_SCHEDULING_FORBIDDEN_CLIENT/);
    }
    // The broker's own person check (behind `scheduling.respond`) is a write: `editor` cannot approve.
    const answer = async (kind: "editor" | "ui") => {
      const b = new ScheduleConsentBroker();
      let id = "";
      b.setBroadcast((_m, p) => {
        id = (p as { requestId: string }).requestId;
      });
      const pending = b.request({ peerId: "peer:aa", fromMs: 0, toMs: 1 }, 60_000);
      expect(b.respondFrom(id, true, { kind, answerSource: "human" })).toBe(true);
      return pending;
    };
    expect(await answer("editor")).toBe(false);
    expect(await answer("ui")).toBe(true);
  });

  test("workflow.list shows sources to editor", async () => {
    const db = fresh();
    upsertWorkflowByName(db, "mine", null, JSON.stringify(FIXTURE_STEPS), 10);
    const out = await dispatchAutomationRpc({
      method: "workflow.list",
      params: {},
      db,
      clientKind: "editor",
    });
    const rows = (out as { value: { workflows: { source?: unknown }[] } }).value.workflows;
    expect(rows[0]?.source).toEqual({ kind: "local" });
  });

  test("editor cannot export, import or schedule a workflow", async () => {
    const db = fresh();
    upsertWorkflowByName(db, "mine", null, JSON.stringify(FIXTURE_STEPS), 10);
    let asked = 0;
    const audits: string[] = [];
    const vault = createMockVault();
    const vaultSet = vault.set.bind(vault);
    const vaultWrites: string[] = [];
    vault.set = async (key, value) => {
      vaultWrites.push(key);
      await vaultSet(key, value);
    };
    const ctx = {
      db,
      callerKind: "editor" as const,
      askOwner: async () => {
        asked += 1;
        return { approved: false as const, reason: "declined" as const };
      },
      vault,
      recordAudit: (type: string) => {
        audits.push(type);
      },
    };
    const codeOf = (e: unknown) =>
      (e as { rpcData?: { code?: string }; code?: string }).rpcData?.code ??
      (e as { code?: string }).code;
    // Export is a WRITE: it creates the share keypair on first use and signs with the owner's key.
    const refused = dispatchWorkflowImportRpc("workflow.export", { name: "mine" }, ctx);
    expect(await refused.then(() => "resolved", codeOf)).toBe(IMPORT_ERR.LOCAL_ONLY);
    expect(vaultWrites).toEqual([]);
    expect(audits).toEqual([]);
    // The fixture guard: the terminal's export creates the key, signs and records its row.
    const cliCtx = { ...ctx, callerKind: "cli" as const };
    const exported = await dispatchWorkflowImportRpc("workflow.export", { name: "mine" }, cliCtx);
    expect(vaultWrites.length).toBeGreaterThan(0);
    expect(audits).toEqual(["workflow.export"]);
    const bundle = (exported as { value: { bundle: string } }).value.bundle;
    expect(typeof bundle).toBe("string");
    const viaRpc = dispatchWorkflowImportRpc("workflow.import", { bundle, dryRun: true }, ctx);
    expect(await viaRpc.then(() => "resolved", codeOf)).toBe(IMPORT_ERR.LOCAL_ONLY);
    // The core's own check, which the RPC's would otherwise hide.
    const deps = {
      db,
      now: () => 9_000_000,
      askOwner: ctx.askOwner,
      clientKind: "editor" as const,
    };
    const core = importWorkflowBundle(deps, { bundleText: bundle, dryRun: true });
    expect(await core.then(() => "resolved", codeOf)).toBe(IMPORT_ERR.LOCAL_ONLY);
    expect(asked).toBe(0);
    const saved = await rejection(
      dispatchAutomationRpc({
        method: "workflow.save",
        params: { name: "timed", stepsJson: JSON.stringify(FIXTURE_STEPS), schedule: "0 9 * * *" },
        db,
        clientKind: "editor",
      }),
    );
    expect(saved ?? "resolved").toMatch(/ERR_SCHEDULE_LOCAL_ONLY/);
  });
});

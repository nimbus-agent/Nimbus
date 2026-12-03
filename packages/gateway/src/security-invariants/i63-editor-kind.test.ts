import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { makeRemediationHarness, pick } from "../../test/helpers/remediation-harness.ts";
import type { SynthesisRunner } from "../agents/_lib/synthesis-llm.ts";
import {
  createMemoryIndexDb,
  EMPTY_NIMBUS_VAULT,
  syncTestContext,
} from "../connectors/connector-sync-test-helpers.ts";
import { syncPagerdutyIncidentItems } from "../connectors/pagerduty-sync.ts";
import { EGRESS_BEARING_CLIENT_KINDS } from "../egress/egress-bearing-kinds.ts";
import { seedPostmortemRecord } from "../incident/__fixtures__/postmortem-seed.ts";
import { getProposal } from "../incident/proposal-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { mayUseOwnerScopedOncall } from "../ipc/agents-rpc/params-people.ts";
import { dispatchIncidentRpc, type IncidentRpcCtx } from "../ipc/incident-rpc.ts";
import { dispatchIncidentUpdateRpc } from "../ipc/incident-update-rpc.ts";
import { dispatchInvestigationRpc } from "../ipc/investigation-rpc.ts";
import { dispatchItemsRpc } from "../ipc/items-rpc.ts";
import { dispatchPostmortemRpc, type PostmortemRpcCtx } from "../ipc/postmortem-rpc.ts";
import { dispatchPrereviewRpc } from "../ipc/prreview-rpc.ts";
import { ClientKindStore } from "../ipc/server/client-kind.ts";
import type { ServerCtx } from "../ipc/server/context.ts";
import { tryDispatchOncallNowRpc } from "../ipc/server/dispatchers/ops-rpcs.ts";
import {
  COMPUTER_USE_OFFER_BY_KIND,
  CONNECTOR_WRITE_OFFER_BY_KIND,
  USER_MCP_OFFER_BY_KIND,
} from "../ipc/server/inline-handlers.ts";
import { dispatchUpdateSynthesisRpc } from "../ipc/update-synthesis-rpc.ts";
import { APPROVER_BY_KIND, CAPTURE_ROLE_BY_KIND } from "../mcp-sink/capture-client-policy.ts";
import { seedDb, seedGithubPr } from "../prreview/__fixtures__/prereview-seed.ts";
import type { TargetedFetchOutcome } from "../sync/targeted-fetch.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

const EDITOR = { kind: "editor", clientId: "c1" } as const;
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
  return { db, now: () => 9_000_000, runner };
}

describe("I63 — a declared editor connection reads the owner's views and never writes or approves", () => {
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
    ];
    for (const [method, params] of reads) {
      const msg = await rejection(dispatchIncidentRpc(method, params, incidentCtx(db), EDITOR));
      expect(msg ?? "", method).not.toMatch(FORBIDDEN);
    }
    const updateCtx = { db, now: () => 9_000_000, chatops: () => undefined };
    for (const [method, params] of [
      ["incident.update", { id: recordId }],
      ["incident.updateQueue", {}],
    ] as const) {
      const msg = await rejection(dispatchIncidentUpdateRpc(method, params, updateCtx, EDITOR));
      expect(msg ?? "", method).not.toMatch(FORBIDDEN);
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
      ["incident.runbookRun", step],
      ["incident.runbookDone", step],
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

  test("incident.proposals never revives for editor", async () => {
    const db = new Database(":memory:");
    dbs.push(db);
    LocalIndex.ensureSchema(db);
    const h = makeRemediationHarness(db, new LocalIndex(db));
    const rbId = pick(h, "rollback_deploy");
    db.run("UPDATE incident_proposal SET status = 'denied' WHERE id = ?", [rbId]);
    const ctx = incidentCtx(db, { remediation: h.svc });
    const ask = (kind: "editor" | "cli", params: unknown) =>
      dispatchIncidentRpc("incident.proposals", params, ctx, { kind, clientId: "c1" });
    await ask("editor", { id: h.recordId });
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
    const msg = await rejection(
      dispatchPrereviewRpc(
        "prreview.run",
        { url: "https://github.com/acme/web/pull/1" },
        { db, now: () => 1 },
        EDITOR,
      ),
    );
    expect(msg ?? "").not.toMatch(/ERR_PREREVIEW_FORBIDDEN_CLIENT/);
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

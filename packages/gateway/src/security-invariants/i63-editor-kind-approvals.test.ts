import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import { DEFAULT_MCP_SINK_CONFIG } from "../config/mcp-sink-toml.ts";
import { upsertDoorApprovals } from "../connectors/connector-writes/door-approval-store.ts";
import type { ToolExecutor } from "../engine/executor.ts";
import { LocalIndex } from "../index/local-index.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { dispatchApprovalsRpc } from "../ipc/approvals-rpc.ts";
import { handleAgentWritesStatus } from "../ipc/connector-rpc-handlers/agent-writes.ts";
import {
  handleConnectorWritesEnable,
  type ModelWritesDeps,
} from "../ipc/connector-rpc-handlers/model-writes.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";
import { resolveCaptureCapability } from "../mcp-sink/capture-capability.ts";
import {
  APPROVAL_READ_BY_KIND,
  CAPTURE_DECIDER_BY_KIND,
  CAPTURE_ROLE_BY_KIND,
} from "../mcp-sink/capture-client-policy.ts";
import {
  acceptCapture,
  type CaptureGateDeps,
  getCapture,
  listCaptures,
  purgeCapture,
  rejectCapture,
  revokeCapture,
  submitCapture,
} from "../mcp-sink/capture-gate.ts";
import { CaptureAttemptLimiter, CaptureRefusalCounter } from "../mcp-sink/capture-rate-limit.ts";
import { CaptureStore } from "../mcp-sink/capture-store.ts";
import type { ActDeps } from "../mcp-sink/capture-types.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

const EDITOR = { kind: "editor", clientId: "c1" } as const;
const FORBIDDEN = /ERR_CAPTURE_FORBIDDEN_CLIENT/;
const DECIDER_MSG =
  "deciding, revoking or purging a capture needs a connection that declared cli or ui";
const ACTION_ID = "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const caller = (kind: ClientKind) => ({ kind, clientId: "c1" });

/** The rejection message of `p` (with its code, if any), or `null` when it resolved. */
async function rejection(p: Promise<unknown>): Promise<string | null> {
  return p.then(
    () => null,
    (e: unknown) => {
      const err = e as { message?: string; code?: string; rpcData?: { code?: string } };
      return `${err.rpcData?.code ?? err.code ?? ""} ${err.message ?? String(e)}`;
    },
  );
}

/** The capture gate with the act door on and one proposed action row; `run` counts executions. */
function gateWithAction() {
  const db = openMigratedMemoryDb();
  dbs.push(db);
  const cap = resolveCaptureCapability(
    {
      ok: true,
      config: { ...DEFAULT_MCP_SINK_CONFIG, enabled: true, kinds: ["decision", "action"] },
    },
    { capabilitiesDisabled: new Set<string>() },
  );
  let seq = 0;
  const gate: CaptureGateDeps = {
    db,
    store: new CaptureStore(db),
    capability: () => cap,
    limiter: new CaptureAttemptLimiter(),
    refusals: new CaptureRefusalCounter(),
    newId: () => `cap_${String(++seq).padStart(32, "0")}`,
    now: () => 1_000,
    classifyAction: () => ({ kind: "proposable", basis: "approved" }),
    verifyActionDefinition: () => Promise.resolve({ ok: true }),
    isServiceConfigured: () => Promise.resolve(true),
    actionDestinationRefusal: () => undefined,
  };
  gate.store.insert({
    id: ACTION_ID,
    kind: "action",
    state: "proposed",
    itemId: null,
    payloadJson: JSON.stringify({
      actionType: "slack.message.post",
      input: { channel: "C9999ZZZZ", text: "hi" },
      summary: "why",
    }),
    payloadBytes: 10,
    clientLabel: "agent",
    labelSource: "declared",
    sessionId: "agent-conn",
    createdAt: 500,
    expiresAt: 500 + 3_600_000,
  });
  const run = { count: 0 };
  // humanOnly: the approvals path's deps, so nothing but the kind check stands in the way.
  const act: ActDeps = {
    humanOnly: true,
    execute: () => {
      run.count += 1;
      return Promise.resolve({ status: "ok", result: {} });
    },
  };
  const stateOf = (id: string) => gate.store.get(id)?.state;
  return { gate, act, run, stateOf };
}

describe("I63 — editor reads the approvals queue but approves nothing, on approvals or captures", () => {
  test("APPROVAL_READ_BY_KIND and CAPTURE_DECIDER_BY_KIND hold exactly their sets", () => {
    const on = (t: Readonly<Record<string, boolean>>) =>
      Object.entries(t)
        .filter(([, v]) => v)
        .map(([k]) => k)
        .sort();
    expect(on(APPROVAL_READ_BY_KIND)).toEqual(["cli", "editor", "ui"]);
    expect(on(CAPTURE_DECIDER_BY_KIND)).toEqual(["cli", "ui", "unknown"]);
    // Every kind of both tables is a kind of the role table (total over the same `ClientKind`).
    const kinds = Object.keys(CAPTURE_ROLE_BY_KIND).sort();
    expect(Object.keys(APPROVAL_READ_BY_KIND).sort()).toEqual(kinds);
    expect(Object.keys(CAPTURE_DECIDER_BY_KIND).sort()).toEqual(kinds);
  });

  test("editor reads the approvals queue", async () => {
    const { gate } = gateWithAction();
    const rpc = { gate };
    for (const [method, params] of [
      ["approvals.list", {}],
      ["approvals.get", { id: ACTION_ID }],
    ] as const) {
      const out = await dispatchApprovalsRpc(method, params, rpc, EDITOR);
      expect(out.kind, method).toBe("hit");
      // The fixture guard: an mcp connection is refused the same call.
      const mcp = await rejection(dispatchApprovalsRpc(method, params, rpc, caller("mcp")));
      expect(mcp ?? "resolved", method).toMatch(FORBIDDEN);
    }
    const listed = await dispatchApprovalsRpc("approvals.list", {}, rpc, EDITOR);
    const proposals = (listed as { value: { proposals: { id: string }[] } }).value.proposals;
    expect(proposals.map((p) => p.id)).toEqual([ACTION_ID]);
  });

  test("editor cannot approve or decline", async () => {
    const { gate, run, stateOf } = gateWithAction();
    for (const method of ["approvals.approve", "approvals.decline"]) {
      const msg = await rejection(
        dispatchApprovalsRpc(method, { id: ACTION_ID }, { gate }, EDITOR),
      );
      expect(msg ?? "resolved", method).toMatch(FORBIDDEN);
      expect(msg ?? "", method).toContain(
        "approving or declining needs a connection that declared cli or ui",
      );
    }
    expect(run.count).toBe(0);
    expect(stateOf(ACTION_ID)).toBe("proposed");
    // The fixture guard: the terminal declines the same row.
    expect(
      await dispatchApprovalsRpc("approvals.decline", { id: ACTION_ID }, { gate }, caller("cli")),
    ).toEqual({ kind: "hit", value: { id: ACTION_ID, state: "rejected" } });
  });

  test("editor cannot accept or reject an action capture", async () => {
    const { gate, act, run, stateOf } = gateWithAction();
    const accepted = await rejection(
      Promise.resolve().then(async () => acceptCapture(gate, EDITOR, ACTION_ID, act)),
    );
    expect(accepted ?? "resolved").toMatch(FORBIDDEN);
    expect(accepted ?? "").toContain(DECIDER_MSG);
    expect(run.count).toBe(0);
    expect(stateOf(ACTION_ID)).toBe("proposed");
    const rejected = await rejection(
      Promise.resolve().then(() => rejectCapture(gate, EDITOR, ACTION_ID)),
    );
    expect(rejected ?? "resolved").toMatch(FORBIDDEN);
    expect(stateOf(ACTION_ID)).toBe("proposed");
    const decided = gate.db
      .query("SELECT COUNT(*) AS n FROM audit_log WHERE action_type LIKE 'capture.%'")
      .get() as { n: number };
    expect(decided.n).toBe(0);
    // The fixture guard: the terminal's accept of the same row executes it.
    expect(await acceptCapture(gate, caller("cli"), ACTION_ID, act)).toMatchObject({
      state: "executed",
    });
    expect(run.count).toBe(1);
  });

  test("editor cannot accept or reject a non-action proposal", async () => {
    // A note lands `live`, never `proposed`: every proposed row is an agent's decision, term or link.
    const { gate } = gateWithAction();
    const decision = { kind: "decision", payload: { statement: "Adopt WAL" } };
    const a = await submitCapture(gate, caller("mcp"), decision);
    const b = await submitCapture(gate, caller("mcp"), decision);
    const accepted = await rejection(
      Promise.resolve().then(async () => acceptCapture(gate, EDITOR, a.id)),
    );
    expect(accepted ?? "resolved").toMatch(FORBIDDEN);
    expect(accepted ?? "").toContain(DECIDER_MSG);
    const rejected = await rejection(
      Promise.resolve().then(() => rejectCapture(gate, EDITOR, b.id)),
    );
    expect(rejected ?? "resolved").toMatch(FORBIDDEN);
    expect(rejected ?? "").toContain(DECIDER_MSG);
    expect(gate.store.get(a.id)?.state).toBe("proposed");
    expect(gate.store.get(b.id)?.state).toBe("proposed");
    // The fixture guard: the terminal accepts and rejects the same rows.
    expect(await acceptCapture(gate, caller("cli"), a.id)).toMatchObject({ state: "accepted" });
    expect(rejectCapture(gate, caller("cli"), b.id)).toEqual({ id: b.id, state: "rejected" });
  });

  test("editor cannot revoke an accepted capture or purge a finished action", async () => {
    const { gate, act } = gateWithAction();
    const count = (sql: string): number => (gate.db.query(sql).get() as { n: number }).n;
    const evidence = () => [
      count("SELECT COUNT(*) AS n FROM item WHERE service = 'nimbus'"),
      count("SELECT COUNT(*) AS n FROM decision_record"),
      count("SELECT COUNT(*) AS n FROM audit_log"),
    ];
    const d = await submitCapture(gate, caller("mcp"), {
      kind: "decision",
      payload: { statement: "Adopt WAL" },
    });
    await acceptCapture(gate, caller("cli"), d.id);
    await acceptCapture(gate, caller("cli"), ACTION_ID, act);
    const before = evidence();
    expect(before[0]).toBe(1);
    expect(before[1]).toBe(1);
    for (const [id, verb] of [
      [d.id, revokeCapture],
      [ACTION_ID, purgeCapture],
    ] as const) {
      const msg = await rejection(Promise.resolve().then(() => verb(gate, EDITOR, id)));
      expect(msg ?? "resolved", id).toMatch(FORBIDDEN);
      expect(msg ?? "", id).toContain(DECIDER_MSG);
    }
    expect(gate.store.get(d.id)?.state).toBe("accepted");
    expect(gate.store.get(ACTION_ID)?.state).toBe("executed");
    expect(evidence()).toEqual(before);
    // The fixture guard: the terminal revokes and purges the same rows.
    expect(revokeCapture(gate, caller("cli"), d.id)).toEqual({ id: d.id, state: "revoked" });
    expect(purgeCapture(gate, caller("cli"), ACTION_ID)).toEqual({
      id: ACTION_ID,
      state: "purged",
    });
  });

  test("editor still lists and reads captures", () => {
    const { gate } = gateWithAction();
    expect(listCaptures(gate, EDITOR, {}).captures.map((c) => c.id)).toEqual([ACTION_ID]);
    expect(getCapture(gate, EDITOR, ACTION_ID)).toMatchObject({ id: ACTION_ID, state: "proposed" });
    // The fixture guard: an mcp connection is refused the same reads.
    expect(() => listCaptures(gate, caller("mcp"), {})).toThrow(FORBIDDEN);
  });

  test("unknown still accepts an action capture", async () => {
    // The non-goal, pinned: `unknown`'s owner role (I28's stated bound) is unchanged by this slice.
    const { gate, act, run, stateOf } = gateWithAction();
    expect(await acceptCapture(gate, caller("unknown"), ACTION_ID, act)).toMatchObject({
      state: "executed",
    });
    expect(run.count).toBe(1);
    expect(stateOf(ACTION_ID)).toBe("executed");
  });

  test("the capture-decider check sits before every store read, claim and state write", async () => {
    const act = stripComments(await read("packages/gateway/src/mcp-sink/capture-act.ts"));
    const accept = act.slice(act.indexOf("export async function acceptAction"));
    const order = [
      "cap.actionEnabled",
      "CAPTURE_ROLE_BY_KIND[caller.kind]",
      "requireCaptureDecider(caller)",
      'row.state !== "proposed"',
      "deps.store.claimAction(",
      "act.execute(",
    ].map((s) => accept.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
    // Line-ending agnostic: each slice ends at a LF-only marker, which a CRLF checkout would miss.
    const body = async (file: string, fn: string) => {
      const src = stripComments(await read(`packages/gateway/src/mcp-sink/${file}`)).replace(
        /\r\n/g,
        "\n",
      );
      const start = src.indexOf(`export function ${fn}(`);
      expect(start, fn).toBeGreaterThan(0);
      return src.slice(start, src.indexOf("\n}\n", start));
    };
    const pins: [string, string, string[]][] = [
      ["capture-gate.ts", "acceptCapture", ["acceptAction(", "dbTransaction(deps.db"]],
      [
        "capture-gate.ts",
        "rejectCapture",
        ['row.state !== "proposed"', "deps.store.markRejected("],
      ],
      ["capture-gate/owner-verbs.ts", "revokeCapture", ["deps.store.markRevoked("]],
      ["capture-gate/owner-verbs.ts", "purgeCapture", ["deps.store.deleteFinishedAction("]],
    ];
    for (const [file, fn, after] of pins) {
      const src = await body(file, fn);
      const steps = [
        "requireOwner(caller)",
        "requireCaptureDecider(caller)",
        "deps.store.get(id)",
        ...after,
      ].map((s) => src.indexOf(s));
      expect(
        steps.every((i) => i >= 0),
        fn,
      ).toBe(true);
      expect(
        [...steps].sort((x, y) => x - y),
        fn,
      ).toEqual(steps);
    }
  });

  test("editor is refused the connector approval paths", async () => {
    const db = new Database(":memory:");
    dbs.push(db);
    LocalIndex.ensureSchema(db);
    upsertDoorApprovals(
      db,
      "agent",
      "github",
      [{ toolId: "github_issue_create", definitionSha256: "a".repeat(64) }],
      1,
    );
    const listed: string[] = [];
    const deps = (kind: ClientKind) =>
      ({
        db,
        toolExecutor: {} as ToolExecutor,
        getEnforcedPolicy: () => ({ capabilitiesDisabled: new Set<string>() }),
        now: () => 1_000,
        listServerTools: async (service: string) => {
          listed.push(service);
          return undefined;
        },
        clientKind: kind,
      }) as unknown as ModelWritesDeps;
    const enable = (kind: ClientKind) =>
      rejection(handleConnectorWritesEnable({ door: "agent", service: "github" }, deps(kind)));
    expect((await enable("editor")) ?? "resolved").toMatch(/ERR_CONNECTOR_WRITES_AGENT_CLIENT/);
    const stored = await handleAgentWritesStatus(deps("editor"));
    expect(stored.checked).toBe(false);
    expect(stored.services.map((s) => s.service)).toEqual(["github"]);
    expect(listed).toEqual([]);
    // The fixture guard: the terminal's status does list the connector.
    expect((await handleAgentWritesStatus(deps("cli"))).checked).toBe(true);
    expect(listed).toEqual(["github"]);
  });
});

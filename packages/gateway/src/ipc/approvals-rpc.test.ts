import { describe, expect, test } from "bun:test";

import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { row, withConfirm } from "../connectors/connector-writes/types.ts";
import { APPROVAL_READ_BY_KIND, APPROVER_BY_KIND } from "../mcp-sink/capture-client-policy.ts";
import { createMockVault } from "../vault/mock.ts";
import { APPROVALS_METHODS, dispatchApprovalsRpc } from "./approvals-rpc.ts";
import { ConsentCoordinatorImpl } from "./consent.ts";
import { createStreamRegistry } from "./engine-ask-stream.ts";
import { checkLanMethodAllowed, LanError } from "./lan-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { phase4RpcSkipped, type ServerCtx } from "./server/context.ts";
import { tryDispatchPhase4Rpc } from "./server/dispatchers.ts";
import type { CreateIpcServerOptions } from "./server/options.ts";
import {
  FakeConsent,
  HOUR,
  OWNER,
  rpcError,
  setupApprovalsRpcTests,
} from "./testing/approvals-rpc.test-helpers.ts";

const KINDS = Object.keys(APPROVER_BY_KIND) as ClientKind[];

const fixture = setupApprovalsRpcTests();
const { writesOf, insertAction, makeCtx, call } = fixture;

describe("who may use approvals.*", () => {
  test("APPROVER_BY_KIND is true exactly for cli and ui", () => {
    for (const k of KINDS) expect(APPROVER_BY_KIND[k]).toBe(k === "cli" || k === "ui");
  });
  test.each(KINDS.filter((k) => !APPROVER_BY_KIND[k]))(
    "%s is refused approve/decline (and list/get unless a reader); the gate is never reached",
    async (kind) => {
      insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      const reads = ["approvals.list", "approvals.get"];
      for (const m of APPROVALS_METHODS) {
        const before = fixture.store.gets;
        if (APPROVAL_READ_BY_KIND[kind] && reads.includes(m)) {
          await call(m, { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, { clientId: "x", kind });
          continue;
        }
        const e = await rpcError(
          call(
            m,
            { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
            { clientId: "x", kind },
            new FakeConsent(),
          ),
        );
        expect(e.code, `${kind} ${m}`).toBe("ERR_CAPTURE_FORBIDDEN_CLIENT");
        expect(fixture.store.gets, `${kind} ${m}`).toBe(before);
      }
      expect(fixture.store.get("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")?.state).toBe("proposed");
    },
  );
  test("ui is accepted like cli", async () => {
    insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const out = (await call("approvals.list", {}, { clientId: "u", kind: "ui" })) as {
      proposals: unknown[];
    };
    expect(out.proposals).toHaveLength(1);
  });
});

describe("approvals.list and approvals.get", () => {
  test("the list says where proposals are approved", async () => {
    expect(await call("approvals.list", {})).toEqual({ approveIn: "anywhere", proposals: [] });
  });

  const RLO = String.fromCodePoint(0x202e);
  const BS = String.fromCharCode(92);
  test("list and get say where each label came from: the stored source, never a constant (AD7a)", async () => {
    insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", { label: "codex", labelSource: "kit" });
    insertAction("cap_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", { label: "codex" });
    const out = (await call("approvals.list", {})) as {
      proposals: Array<{ id: string; label: string; labelSource: string }>;
    };
    const byId = new Map(out.proposals.map((p) => [p.id, [p.label, p.labelSource]]));
    expect(byId.get("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toEqual(["codex", "kit"]);
    expect(byId.get("cap_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")).toEqual(["codex", "declared"]);
    for (const [id, source] of [
      ["cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "kit"],
      ["cap_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "declared"],
    ] as const) {
      const one = (await call("approvals.get", { id })) as { labelSource: string };
      expect(one.labelSource).toBe(source);
    }
  });

  test("list returns the escaped one-line view with the wave and typedConfirm of the real row", async () => {
    insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", {
      label: 'a"\nType: x',
      summary: `tell them${RLO}now`,
    });
    insertAction("cap_f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0", {
      actionType: "mcp_x.y",
      input: { a: 1 },
    });
    const out = (await call("approvals.list", {})) as {
      proposals: Array<Record<string, unknown>>;
    };
    // slack_message_post is a wave 2 row without a confirm target (read from the table).
    const slack = CONNECTOR_WRITE_ROWS.find((r) => r.toolId === "slack_message_post");
    expect([slack?.wave, slack?.confirm]).toEqual([2, undefined]);
    expect(out.proposals[0]).toEqual({
      id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      actionType: "slack.message.post",
      wave: 2,
      typedConfirm: false,
      label: String.raw`a\"\u000aType: x`,
      labelSource: "declared",
      summary: `tell them${BS}u202enow`,
      createdAt: 500,
      expiresAt: 500 + HOUR,
    });
    expect(out.proposals[1]).toMatchObject({
      id: "cap_f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0",
      wave: null,
      typedConfirm: false,
    });
  });
  test("a row declared wave 4 with a confirm target reads typedConfirm", async () => {
    insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const synthetic = withConfirm(row("slack_message_post", "slack.message.post", "write", 4), {
      template: "{channel}",
    });
    const c = makeCtx({ beforeStateRows: [synthetic] });
    const out = (await call("approvals.list", {}, OWNER, undefined, c)) as {
      proposals: Array<{ wave: number; typedConfirm: boolean }>;
    };
    expect(out.proposals[0]).toMatchObject({ wave: 4, typedConfirm: true });
  });
  test("get adds the escaped verbatim input and the note about the preview", async () => {
    insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", { input: { text: `x${RLO}y` } });
    const out = (await call("approvals.get", { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })) as {
      inputLines: string[];
      note: string;
      id: string;
    };
    expect(out.id).toBe("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(out.inputLines.join("\n")).toContain(`x${BS}u202ey`);
    expect(out.inputLines.join("\n")).not.toContain(RLO);
    expect(out.inputLines.join("\n")).not.toContain("Input (verbatim");
    expect(out.note).toBe(
      "the typed preview and the target's current state appear when you approve",
    );
  });
  test("a decision id is ERR_CAPTURE_STATE and an unknown id is ERR_CAPTURE_NOT_FOUND", async () => {
    fixture.store.insert({
      id: "cap_0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d",
      kind: "decision",
      state: "proposed",
      itemId: null,
      payloadJson: JSON.stringify({ statement: "s" }),
      payloadBytes: 5,
      clientLabel: null,
      labelSource: "declared",
      sessionId: "s",
      createdAt: 1,
      expiresAt: null,
    });
    for (const m of ["approvals.get", "approvals.approve", "approvals.decline"]) {
      expect(
        (
          await rpcError(
            call(m, { id: "cap_0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d0d" }, OWNER, new FakeConsent()),
          )
        ).code,
      ).toBe("ERR_CAPTURE_STATE");
      expect(
        (
          await rpcError(
            call(m, { id: "cap_08080808080808080808080808080808" }, OWNER, new FakeConsent()),
          )
        ).code,
      ).toBe("ERR_CAPTURE_NOT_FOUND");
    }
  });
});

describe("approvals.decline", () => {
  test("rejects a proposed action, audited as capture.reject, and dispatches nothing", async () => {
    insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(await call("approvals.decline", { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })).toEqual(
      {
        id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        state: "rejected",
      },
    );
    expect(fixture.dispatched).toEqual([]);
    const audit = fixture.db
      .query("SELECT hitl_status FROM audit_log WHERE action_type = 'capture.reject'")
      .all();
    expect(audit).toEqual([{ hitl_status: "rejected" }]);
  });
  test("an executed action cannot be declined, and the sink being off does not stop a decline", async () => {
    insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    fixture.store.claimAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", 1_000);
    fixture.store.finalizeAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "executed", {}, 1_000);
    expect(
      (await rpcError(call("approvals.decline", { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" })))
        .code,
    ).toBe("ERR_CAPTURE_STATE");
    insertAction("cap_0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c");
    fixture.sinkOn = false;
    expect(
      (await call("approvals.decline", { id: "cap_0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c0c" })) as {
        state: string;
      },
    ).toMatchObject({
      state: "rejected",
    });
  });
});

describe("the method table", () => {
  test("APPROVALS_METHODS is exactly the four names, each routed; others miss", async () => {
    expect([...APPROVALS_METHODS]).toEqual([
      "approvals.list",
      "approvals.get",
      "approvals.approve",
      "approvals.decline",
    ]);
    for (const m of APPROVALS_METHODS) {
      const out = await dispatchApprovalsRpc(
        m,
        { id: "cap_07070707070707070707070707070707" },
        fixture.ctx,
        {
          clientId: "x",
          kind: "mcp",
        },
      ).catch(() => ({ kind: "hit" as const }));
      expect(out.kind).toBe("hit");
    }
    expect(await dispatchApprovalsRpc("approvals.nonesuch", {}, fixture.ctx, OWNER)).toEqual({
      kind: "miss",
    });
  });
});

function serverCtx(
  overrides: Partial<CreateIpcServerOptions>,
  kinds: Record<string, ClientKind>,
): ServerCtx {
  return {
    options: { listenPath: "", vault: createMockVault(), version: "test", ...overrides },
    consentImpl: new ConsentCoordinatorImpl(() => undefined),
    startedAtMs: Date.now(),
    streamRegistry: createStreamRegistry(),
    broadcastNotification: () => {},
    getAgentInvokeHandler: () => undefined,
    getWorkflowRunHandler: () => undefined,
    getClientKind: (id: string) => kinds[id] ?? "unknown",
  } as unknown as ServerCtx;
}

describe("routing through tryDispatchPhase4Rpc (the entry server.ts calls)", () => {
  test.each([...APPROVALS_METHODS])(
    "%s reaches the handler with the CONNECTION's kind, never a param",
    async (method) => {
      insertAction("cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      const s = serverCtx({ captureRpcCtx: fixture.ctx }, { o: "cli", u: "unknown", m: "mcp" });
      // An undeclared connection claiming cli in the params is still refused.
      for (const id of ["u", "m"]) {
        await expect(
          tryDispatchPhase4Rpc(
            s,
            method,
            { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", clientKind: "cli", kind: "cli" },
            id,
          ),
        ).rejects.toMatchObject({ rpcData: { code: "ERR_CAPTURE_FORBIDDEN_CLIENT" } });
      }
      // A declared cli connection reaches the handler (list, get and decline answer; approve is
      // refused DISABLED only because this server context has no consent channel wired to a client).
      if (method === "approvals.list") {
        expect(await tryDispatchPhase4Rpc(s, method, {}, "o")).toMatchObject({
          proposals: [{ id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }],
        });
      } else if (method === "approvals.get") {
        expect(
          await tryDispatchPhase4Rpc(
            s,
            method,
            { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
            "o",
          ),
        ).toMatchObject({
          id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        });
      } else if (method === "approvals.decline") {
        expect(
          await tryDispatchPhase4Rpc(
            s,
            method,
            { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
            "o",
          ),
        ).toEqual({
          id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          state: "rejected",
        });
      } else {
        // The route hands approve the server's own coordinator: no client writer, so the executor's
        // prompt cannot be delivered and the proposal is not executed.
        const out = (await tryDispatchPhase4Rpc(
          s,
          method,
          { id: "cap_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
          "o",
        )) as {
          state: string;
        };
        expect(out.state).not.toBe("executed");
        expect(writesOf()).toEqual([]);
      }
    },
  );

  test("skipped when captureRpcCtx is unset; an unknown approvals method falls through", async () => {
    const none = serverCtx({}, { o: "cli" });
    expect(await tryDispatchPhase4Rpc(none, "approvals.list", {}, "o")).toBe(phase4RpcSkipped);
    const s = serverCtx({ captureRpcCtx: fixture.ctx }, { o: "cli" });
    expect(await tryDispatchPhase4Rpc(s, "approvals.nonesuch", {}, "o")).toBe(phase4RpcSkipped);
  });

  test("capture.mine routes with the connection's kind", async () => {
    const s = serverCtx({ captureRpcCtx: fixture.ctx }, { m: "mcp", o: "cli" });
    expect(await tryDispatchPhase4Rpc(s, "capture.mine", {}, "m")).toEqual({ captures: [] });
    await expect(tryDispatchPhase4Rpc(s, "capture.mine", {}, "o")).rejects.toMatchObject({
      rpcData: { code: "ERR_CAPTURE_FORBIDDEN_CLIENT" },
    });
  });
});

describe("LAN: the denylist trap", () => {
  test.each([...APPROVALS_METHODS, "capture.mine"])(
    "%s is not callable over LAN, even with writes granted",
    (method) => {
      for (const writeAllowed of [true, false]) {
        expect(() => checkLanMethodAllowed(method, { peerId: "p", writeAllowed })).toThrow(
          LanError,
        );
      }
    },
  );
});

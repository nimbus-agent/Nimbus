// `security.respond` through the real phase 4 chain: who may call it, what it sends, and what it says happened.
import { describe, expect, test } from "bun:test";
import type { ActionResult, PlannedAction } from "../engine/types.ts";
import { checkLanMethodAllowed } from "./lan-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import { phase4RpcSkipped, type ServerCtx } from "./server/context.ts";
import { demoRefusal } from "./server/demo-gate.ts";
import { tryDispatchSecurityRespondRpc } from "./server/dispatchers/security-respond-rpcs.ts";
import { tryDispatchPhase4Rpc } from "./server/dispatchers.ts";
import { RpcMethodError } from "./server/rpc-error.ts";

const USER = "00u118oQYT4TBGuay0g4";
const SUSPEND = { change: "suspend", target: USER, login: "sam@example.test" };
const CLOSE = { change: "close", target: "firehydrant:inc-1" };

const replyOf = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const ok = (result: unknown): ActionResult => ({ status: "ok", result });
const CONFIRMED = ok(replyOf({ ok: true, confirmed: true }));

interface Options {
  readonly kind?: ClientKind;
  readonly ready?: boolean;
  readonly wired?: boolean;
  readonly answer?: (told: { onAsk: () => void; onNonHuman: () => void }) => ActionResult;
}

function harness(o: Options = {}) {
  const actions: PlannedAction[] = [];
  const clients: string[] = [];
  const make = (told: { clientId: string; onAsk: () => void; onNonHuman: () => void }) => {
    clients.push(told.clientId);
    return {
      execute: async (action: PlannedAction) => {
        actions.push(action);
        if (o.answer !== undefined) return o.answer(told);
        told.onAsk();
        return CONFIRMED;
      },
    };
  };
  const securityTriage = o.wired === false ? undefined : { make, ready: () => o.ready ?? true };
  const ctx = {
    options: { securityTriage },
    getClientKind: () => o.kind ?? "cli",
  } as unknown as ServerCtx;
  const call = (params: unknown, clientId = "conn-7") =>
    tryDispatchPhase4Rpc(ctx, "security.respond", params, clientId);
  return { ctx, actions, clients, call };
}

async function refusal(call: Promise<unknown>): Promise<RpcMethodError> {
  const error = await call.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof RpcMethodError)) throw new Error(`not refused: ${String(error)}`);
  return error;
}

describe("what is sent", () => {
  test.each([
    [SUSPEND, "okta.user.suspend", "okta_okta_user_suspend"],
    [{ ...SUSPEND, change: "unsuspend" }, "okta.user.unsuspend", "okta_okta_user_unsuspend"],
  ])("%o", async (params, type, mcpToolId) => {
    const h = harness();
    expect(await h.call(params)).toEqual({ outcome: "executed", target: USER, actionType: type });
    const input = { userId: USER, login: SUSPEND.login };
    expect(h.actions).toEqual([{ type, payload: { mcpToolId, input } }]);
    expect(h.clients).toEqual(["conn-7"]);
  });

  test.each([
    ["resolve", "inc-1"],
    ["close", "firehydrant:inc-1"],
  ])("%s %s", async (change, target) => {
    const h = harness();
    const type = `firehydrant.incident.${change}`;
    expect(await h.call({ change, target })).toMatchObject({ target: "inc-1", actionType: type });
    const mcpToolId = `firehydrant_firehydrant_incident_${change}`;
    expect(h.actions).toEqual([{ type, payload: { mcpToolId, input: { incidentId: "inc-1" } } }]);
  });
});

describe("who may call it", () => {
  test("only cli and ui, before anything else is looked at", async () => {
    expect(await harness({ kind: "ui" }).call(CLOSE)).toMatchObject({ outcome: "executed" });
    for (const kind of ["editor", "mcp", "unknown", "http", "chatops", "fleet", "push"] as const) {
      const h = harness({ kind });
      expect((await refusal(h.call("not params"))).message).toContain(
        "ERR_SECURITY_FORBIDDEN_CLIENT",
      );
      expect(h.clients).toEqual([]);
    }
  });

  test("not over LAN, not on a demo gateway, not without a connection or an executor", async () => {
    expect(() =>
      checkLanMethodAllowed("security.respond", { peerId: "p", writeAllowed: true }),
    ).toThrow(/not callable over LAN/);
    expect(demoRefusal("security.respond")).toBeInstanceOf(RpcMethodError);
    expect((await refusal(harness().call(CLOSE, ""))).rpcCode).toBe(-32602);
    const unbound = harness({ ready: false });
    expect((await refusal(unbound.call(CLOSE))).message).toContain(
      "ERR_SECURITY_RESPOND_UNAVAILABLE",
    );
    expect(unbound.clients).toEqual([]);
  });

  test("an unwired gateway and another method are skipped", async () => {
    const skip = (o: Options, method: string) =>
      tryDispatchSecurityRespondRpc(harness(o).ctx, method, CLOSE, "c");
    expect(await skip({ wired: false }, "security.respond")).toBe(phase4RpcSkipped);
    expect(await skip({}, "security.scan")).toBe(phase4RpcSkipped);
  });

  test("a malformed call asks nobody", async () => {
    const h = harness();
    for (const params of [
      null,
      [],
      "close",
      { target: "inc-1" },
      { change: "toString", target: "inc-1" },
      { change: "close" },
      { ...CLOSE, tool: "gmail_message_send" },
      { ...CLOSE, login: "sam@example.test" },
      { change: "close", target: "inc/1" },
      { change: "close", target: "firehydrant:" },
      { change: "suspend", target: USER },
      { ...SUSPEND, login: "" },
      { ...SUSPEND, login: "x".repeat(181) },
      { ...SUSPEND, target: "sam@example.test" },
      { ...SUSPEND, target: "me" },
    ]) {
      expect((await refusal(h.call(params))).rpcCode).toBe(-32602);
    }
    expect(h.clients).toEqual([]);
  });
});

describe("what it says happened", () => {
  const rejected: ActionResult = { status: "rejected", reason: "declined" };
  /** Declined after telling the handler one thing. */
  const after =
    (event: "onAsk" | "onNonHuman"): NonNullable<Options["answer"]> =>
    (told) => {
      told[event]();
      return rejected;
    };

  test("no prompt is refused; a no is rejected; an answer no person gave is rejected and says so", async () => {
    const refused = await harness({ answer: () => rejected }).call(CLOSE);
    expect(refused).toMatchObject({ outcome: "refused", reason: "declined" });
    const no = await harness({ answer: after("onAsk") }).call(CLOSE);
    expect(no).toMatchObject({ outcome: "rejected", reason: "declined" });
    const script = await harness({ answer: after("onNonHuman") }).call(CLOSE);
    expect(script).toMatchObject({
      outcome: "rejected",
      reason: expect.stringContaining("only a person can approve this change"),
    });
  });

  test.each([
    ["false", replyOf({ confirmed: false })],
    ["missing", replyOf({ ok: true })],
    ["not a boolean", replyOf({ confirmed: "true" })],
    ["not readable", { content: [{ type: "text", text: "done" }] }],
    ["nothing", undefined],
  ])("sent, with a confirmation that is %s: executed and unconfirmed", async (_name, result) => {
    expect(await harness({ answer: () => ok(result) }).call(CLOSE)).toMatchObject({
      outcome: "executed",
      status: "unconfirmed",
    });
  });

  test("the connector's note is passed on, cleaned and cut", async () => {
    const note = `Sessions\u202e may\nstay open. ${"x".repeat(600)}`;
    const h = harness({ answer: () => ok(replyOf({ confirmed: true, note })) });
    const reply = (await h.call(SUSPEND)) as { note: string; status?: string };
    expect(reply.note).toStartWith("Sessions may stay open. x");
    expect(reply.note).toHaveLength(500);
    expect(reply.status).toBeUndefined();
  });

  test("a vendor's error, thrown or reported, is an error with its text cleaned", async () => {
    const text = "Okta: 403\nnot applied";
    const reported = { isError: true, content: [{ type: "text", text }] };
    const answers: NonNullable<Options["answer"]>[] = [
      () => ok(reported),
      () => {
        throw new Error(text);
      },
    ];
    for (const answer of answers) {
      const { message } = await refusal(harness({ answer }).call(SUSPEND));
      expect(message).toStartWith("ERR_SECURITY_RESPOND_FAILED: ");
      expect(message).toContain("Okta: 403 not applied");
    }
  });
});

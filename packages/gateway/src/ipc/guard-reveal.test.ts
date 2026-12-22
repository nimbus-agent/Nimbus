import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { GuardApprovalOutcome } from "../guard/guard-confirm.ts";
import { setGuardContext } from "../guard/guard-context.ts";
import { LocalIndex } from "../index/local-index.ts";
import type { ConsentCoordinator } from "./consent.ts";
import {
  dispatchGuardRevealRpc,
  GUARD_REVEAL_DEFAULT_MS,
  GUARD_REVEAL_MAX_MS,
  type GuardRevealDeps,
  GuardRpcError,
  revealDurationText,
} from "./guard-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";
import type { ServerCtx } from "./server/context.ts";
import { tryDispatchGuardRpc } from "./server/dispatchers/guard-rpcs.ts";
import { RpcMethodError } from "./server/rpc-error.ts";

const NOW = 1_800_000_000_000;
let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  db.run(
    "INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at) VALUES ('zendesk:1', 'zendesk', 'ticket', '1', 't', 0, 0)",
  );
});
afterEach(() => db.close());

function deps(
  outcome: GuardApprovalOutcome,
  asked: unknown[] = [],
  over: Partial<GuardRevealDeps> = {},
): GuardRevealDeps {
  return {
    db,
    approve: async (payload) => {
      asked.push(payload);
      return outcome;
    },
    now: () => NOW,
    outOfDate: () => false,
    ...over,
  };
}

async function call(
  method: string,
  params: unknown,
  d: GuardRevealDeps | undefined,
  kind: ClientKind = "cli",
): Promise<unknown> {
  const out = await dispatchGuardRevealRpc(method, params, kind, () => d);
  if (out.kind === "miss") throw new Error("miss");
  return out.value;
}

async function failure(p: Promise<unknown>): Promise<GuardRpcError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof GuardRpcError) return e;
    throw e;
  }
  throw new Error("did not throw");
}

function reveals(): { item_id: string; expires_at: number; revealed_at: number }[] {
  return db.query("SELECT item_id, expires_at, revealed_at FROM guard_reveal").all() as {
    item_id: string;
    expires_at: number;
    revealed_at: number;
  }[];
}

describe("guard.reveal", () => {
  test("an approved reveal writes guard_reveal with expires_at = now + forMs", async () => {
    const asked: unknown[] = [];
    expect(
      await call(
        "guard.reveal",
        { itemId: "zendesk:1", forMs: 1_800_000 },
        deps("approved", asked),
      ),
    ).toEqual({
      revealed: true,
      itemId: "zendesk:1",
      expiresAt: NOW + 1_800_000,
    });
    expect(asked).toEqual([
      { itemId: "zendesk:1", for: "30 min", until: new Date(NOW + 1_800_000).toLocaleString() },
    ]);
    expect(reveals()).toEqual([
      { item_id: "zendesk:1", expires_at: NOW + 1_800_000, revealed_at: NOW },
    ]);
  });

  test("forMs defaults to one hour and is cut to 24 hours; a second reveal replaces the first", async () => {
    await call("guard.reveal", { itemId: "zendesk:1" }, deps("approved"));
    expect(reveals()[0]?.expires_at).toBe(NOW + GUARD_REVEAL_DEFAULT_MS);
    await call(
      "guard.reveal",
      { itemId: "zendesk:1", forMs: 9 * GUARD_REVEAL_MAX_MS },
      deps("approved"),
    );
    expect(reveals()).toEqual([
      { item_id: "zendesk:1", expires_at: NOW + GUARD_REVEAL_MAX_MS, revealed_at: NOW },
    ]);
    expect(GUARD_REVEAL_DEFAULT_MS).toBe(3_600_000);
    expect(GUARD_REVEAL_MAX_MS).toBe(86_400_000);
  });

  test("an answer other than approved writes nothing and says why", async () => {
    for (const reason of ["declined", "no_answer", "not_a_person"] as const) {
      expect(await call("guard.reveal", { itemId: "zendesk:1" }, deps(reason))).toEqual({
        revealed: false,
        itemId: "zendesk:1",
        reason,
      });
    }
    expect(reveals()).toEqual([]);
  });

  test("an answer that comes after the reveal's own end writes nothing: expired", async () => {
    // The owner is asked at NOW; the answer arrives 2 s later, after a 1 s reveal has ended.
    let t = NOW;
    const late = deps("approved", [], {
      approve: async () => {
        t = NOW + 2000;
        return "approved";
      },
      now: () => t,
    });
    expect(await call("guard.reveal", { itemId: "zendesk:1", forMs: 1000 }, late)).toEqual({
      revealed: false,
      itemId: "zendesk:1",
      reason: "expired",
    });
    expect(reveals()).toEqual([]);
  });

  test("ruling F-3: while the guard is out of date the reveal is recorded and says it applies after the rebuild", async () => {
    const stale = deps("approved", [], { outOfDate: () => true });
    expect(await call("guard.reveal", { itemId: "zendesk:1", forMs: 60_000 }, stale)).toEqual({
      revealed: true,
      itemId: "zendesk:1",
      expiresAt: NOW + 60_000,
      appliesAfterRebuild: true,
    });
    expect(reveals()).toHaveLength(1);
  });

  test("an unknown item is ERR_GUARD_UNKNOWN_ITEM, before anyone is asked", async () => {
    const asked: unknown[] = [];
    const e = await failure(call("guard.reveal", { itemId: "zendesk:2" }, deps("approved", asked)));
    expect(e.rpcCode).toBe(-32000);
    expect(e.message).toStartWith("ERR_GUARD_UNKNOWN_ITEM");
    expect(asked).toEqual([]);
  });

  test("bad params are -32602, before anyone is asked", async () => {
    const asked: unknown[] = [];
    for (const params of [
      undefined,
      {},
      { itemId: "" },
      { itemId: 7 },
      { itemId: "zendesk:1", forMs: 0 },
      { itemId: "zendesk:1", forMs: -5 },
      { itemId: "zendesk:1", forMs: 1.5 },
      { itemId: "zendesk:1", forMs: "1h" },
      { itemId: "zendesk:1", extra: true },
      ["zendesk:1"],
    ]) {
      const e = await failure(call("guard.reveal", params, deps("approved", asked)));
      expect(e.rpcCode).toBe(-32602);
    }
    expect(asked).toEqual([]);
  });
});

describe("guard.revealList and guard.revealRevoke", () => {
  test("list shows unexpired reveals only; revoke removes one, audits it, and needs no approval", async () => {
    db.run("INSERT INTO guard_reveal (item_id, expires_at, revealed_at) VALUES ('a', ?, 1)", [
      NOW + 5,
    ]);
    db.run("INSERT INTO guard_reveal (item_id, expires_at, revealed_at) VALUES ('b', ?, 1)", [NOW]);
    const asked: unknown[] = [];
    expect(await call("guard.revealList", {}, deps("declined", asked))).toEqual({
      reveals: [{ itemId: "a", expiresAt: NOW + 5, revealedAt: 1 }],
    });
    expect(await call("guard.revealRevoke", { itemId: "a" }, deps("declined", asked))).toEqual({
      revoked: true,
    });
    expect(await call("guard.revealRevoke", { itemId: "a" }, deps("declined", asked))).toEqual({
      revoked: false,
    });
    expect(asked).toEqual([]);
    const audit = db.query("SELECT action_type, hitl_status, action_json FROM audit_log").all();
    expect(audit).toEqual([
      {
        action_type: "guard.revealRevoke",
        hitl_status: "not_required",
        action_json: '{"itemId":"a"}',
      },
    ]);
    expect((await failure(call("guard.revealList", { x: 1 }, deps("declined")))).rpcCode).toBe(
      -32602,
    );
    expect((await failure(call("guard.revealRevoke", {}, deps("declined")))).rpcCode).toBe(-32602);
  });
});

describe("revoking what already ended", () => {
  test("an expired or missing reveal is nothing to revoke: revoked false, no audit row", async () => {
    db.run("INSERT INTO guard_reveal (item_id, expires_at, revealed_at) VALUES ('old', ?, 1)", [
      NOW,
    ]);
    for (const itemId of ["old", "never"]) {
      expect(await call("guard.revealRevoke", { itemId }, deps("declined"))).toEqual({
        revoked: false,
      });
    }
    expect(db.query("SELECT COUNT(*) AS n FROM audit_log").get()).toEqual({ n: 0 });
  });
});

describe("the prompt says how long, readably", () => {
  test("durations read as s, min and h, never milliseconds", () => {
    expect(revealDurationText(45_000)).toBe("45 s");
    expect(revealDurationText(1_800_000)).toBe("30 min");
    expect(revealDurationText(3_600_000)).toBe("1 h");
    expect(revealDurationText(5_400_000)).toBe("1 h 30 min");
    expect(revealDurationText(86_400_000)).toBe("24 h");
  });
});

describe("who may call", () => {
  test("only the owner's write kinds: mcp, editor, unknown and the rest are refused before anything runs", async () => {
    for (const kind of ["mcp", "editor", "unknown", "http", "chatops", "fleet", "push"] as const) {
      for (const method of ["guard.reveal", "guard.revealList", "guard.revealRevoke"]) {
        const asked: unknown[] = [];
        const e = await failure(
          call(method, { itemId: "zendesk:1" }, deps("approved", asked), kind),
        );
        expect(e.message).toStartWith("ERR_GUARD_FORBIDDEN_CLIENT");
        expect(asked).toEqual([]);
      }
    }
    expect(reveals()).toEqual([]);
    const ui = await call("guard.revealList", {}, deps("approved"), "ui");
    expect(ui).toEqual({ reveals: [] });
  });

  test("a gateway with no index is ERR_GUARD_UNAVAILABLE; another method is a miss", async () => {
    const e = await failure(call("guard.reveal", { itemId: "zendesk:1" }, undefined));
    expect(e.message).toStartWith("ERR_GUARD_UNAVAILABLE");
    expect(await dispatchGuardRevealRpc("guard.status", {}, "cli", () => undefined)).toEqual({
      kind: "miss",
    });
  });
});

describe("through the server's dispatcher (the real gate)", () => {
  const prompts: string[] = [];
  function ctxOf(
    kind: ClientKind,
    answer: { approved: boolean; typed: string; answerSource: "human" | "auto" },
  ) {
    const impl: ConsentCoordinator = {
      requestConsent: async () => ({ approved: true, answerSource: "human" }),
      requestConfirmedConsent: async (_c, p) => {
        prompts.push(p.prompt);
        return answer;
      },
      rejectAllPending: () => {},
      pendingCount: () => 0,
    };
    return {
      consentImpl: impl,
      options: { localIndex: new LocalIndex(db) },
      getClientKind: () => kind,
    } as unknown as ServerCtx;
  }

  test("the owner's prompt shows the duration and the end time, not milliseconds", async () => {
    prompts.length = 0;
    const ctx = ctxOf("cli", { approved: false, typed: "", answerSource: "human" });
    const before = Date.now();
    await tryDispatchGuardRpc(ctx, "guard.reveal", { itemId: "zendesk:1" }, "c");
    const after = Date.now();
    const prompt = prompts[0] ?? "";
    expect(prompt).toContain("itemId: zendesk:1");
    expect(prompt).toContain("for: 1 h");
    expect(prompt).not.toContain("3600000");
    expect(prompt).not.toContain("forMs");
    const until = /until: (.+)/.exec(prompt)?.[1]?.replace(/^"|"$/g, "") ?? "";
    const allowed = new Set<string>();
    for (let t = before; t <= after + 1000; t += 250) {
      allowed.add(new Date(t + 3_600_000).toLocaleString());
    }
    expect([...allowed]).toContain(until);
    expect(prompt).toContain("reveal to agents");
  });

  test("a person's exact typed answer reveals, and the gate's audit row records it", async () => {
    const ctx = ctxOf("cli", { approved: true, typed: "reveal to agents", answerSource: "human" });
    const out = (await tryDispatchGuardRpc(ctx, "guard.reveal", { itemId: "zendesk:1" }, "c")) as {
      revealed: boolean;
    };
    expect(out.revealed).toBe(true);
    expect(reveals()).toHaveLength(1);
    const audit = db.query("SELECT action_type, hitl_status FROM audit_log").all();
    expect(audit).toEqual([{ action_type: "guard.reveal", hitl_status: "approved" }]);
  });

  test("F-3 wiring: with a guard that was never built the reveal applies after the rebuild", async () => {
    const answer = { approved: true, typed: "reveal to agents", answerSource: "human" as const };
    const plain = await tryDispatchGuardRpc(
      ctxOf("cli", answer),
      "guard.reveal",
      { itemId: "zendesk:1" },
      "c",
    );
    // No guard context: nothing is masked, so nothing waits on a rebuild.
    expect(plain).not.toHaveProperty("appliesAfterRebuild");
    setGuardContext({
      salt: new Uint8Array(32).fill(3),
      own: { domains: new Set(), addresses: new Set() },
    });
    try {
      const out = await tryDispatchGuardRpc(
        ctxOf("cli", answer),
        "guard.reveal",
        { itemId: "zendesk:1" },
        "c",
      );
      expect(out).toMatchObject({ revealed: true, appliesAfterRebuild: true });
    } finally {
      setGuardContext(undefined);
    }
  });

  test("an `auto` answer, or `reveal` typed, writes nothing", async () => {
    for (const answer of [
      { approved: true, typed: "reveal to agents", answerSource: "auto" as const },
      { approved: true, typed: "reveal", answerSource: "human" as const },
    ]) {
      const out = (await tryDispatchGuardRpc(
        ctxOf("cli", answer),
        "guard.reveal",
        { itemId: "zendesk:1" },
        "c",
      )) as {
        revealed: boolean;
        reason: string;
      };
      expect(out.revealed).toBe(false);
      expect(out.reason).toBe(answer.answerSource === "auto" ? "not_a_person" : "declined");
    }
    expect(reveals()).toEqual([]);
  });

  test("mcp is refused with an RPC error", async () => {
    const ctx = ctxOf("mcp", { approved: true, typed: "reveal to agents", answerSource: "human" });
    let caught: unknown;
    try {
      await tryDispatchGuardRpc(ctx, "guard.reveal", { itemId: "zendesk:1" }, "c");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RpcMethodError);
    expect((caught as RpcMethodError).message).toStartWith("ERR_GUARD_FORBIDDEN_CLIENT");
    expect(reveals()).toEqual([]);
  });
});

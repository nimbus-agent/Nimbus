import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import type { ConsentHistoryPage } from "../audit/consent-history.ts";
import { LocalIndex } from "../index/local-index.ts";
import { AuditRpcError, dispatchAuditRpc, requireAuditOwnerReader } from "./audit-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function indexWith(rows: number): LocalIndex {
  const db = new Database(":memory:");
  dbs.push(db);
  LocalIndex.ensureSchema(db);
  const idx = new LocalIndex(db);
  for (let i = 1; i <= rows; i++) {
    idx.recordAudit({
      actionType: `t${String(i)}`,
      hitlStatus: "approved",
      actionJson: JSON.stringify({ answerSource: "human" }),
      timestamp: i * 10,
    });
  }
  return idx;
}

async function call(idx: LocalIndex | undefined, params: unknown): Promise<ConsentHistoryPage> {
  const out = await dispatchAuditRpc("audit.consentHistory", params, {
    index: idx,
    callerKind: "editor",
  });
  if (out.kind !== "hit") throw new Error("miss");
  return out.value as ConsentHistoryPage;
}

async function codeOf(params: unknown, idx: LocalIndex = indexWith(1)): Promise<number> {
  try {
    await call(idx, params);
  } catch (e) {
    if (e instanceof AuditRpcError) return e.rpcCode;
    throw e;
  }
  throw new Error("expected a rejection");
}

describe("audit.consentHistory params", () => {
  test("an unknown param key is -32602", async () => {
    expect(await codeOf({ bogus: 1 })).toBe(-32602);
    expect(await codeOf({ since: 1 })).toBe(-32602);
    expect(await codeOf([])).toBe(-32602);
    expect(await codeOf(null)).toBe(-32602);
  });

  test("limit 0, 101 and 1.5 are -32602; absent is 100", async () => {
    for (const limit of [0, 101, 1.5, "5", -1]) {
      expect(await codeOf({ limit })).toBe(-32602);
    }
    const page = await call(indexWith(101), undefined);
    expect(page.decisions).toHaveLength(100);
    expect(page.hasMore).toBe(true);
    expect((await call(indexWith(101), { limit: 100 })).decisions).toHaveLength(100);
    expect((await call(indexWith(3), { limit: 1 })).decisions).toHaveLength(1);
  });

  test("untilMs below sinceMs, a negative bound and a non-integer bound are -32602", async () => {
    expect(await codeOf({ sinceMs: 20, untilMs: 10 })).toBe(-32602);
    expect(await codeOf({ sinceMs: -1 })).toBe(-32602);
    expect(await codeOf({ untilMs: 1.5 })).toBe(-32602);
    expect(await codeOf({ untilMs: Number.POSITIVE_INFINITY })).toBe(-32602);
    expect(await codeOf({ sinceMs: "1" })).toBe(-32602);
    const page = await call(indexWith(5), { sinceMs: 20, untilMs: 40 });
    expect(page.decisions.map((d) => d.timestamp)).toEqual([40, 30, 20]);
  });

  test("an unknown decision is -32602", async () => {
    for (const decision of ["not_required", "pending", "", 1, null]) {
      expect(await codeOf({ decision })).toBe(-32602);
    }
    const idx = indexWith(2);
    idx.recordAudit({
      actionType: "r",
      hitlStatus: "rejected",
      actionJson: "{}",
      timestamp: 99,
    });
    const page = await call(idx, { decision: "rejected" });
    expect(page.decisions.map((d) => d.actionType)).toEqual(["r"]);
  });

  test("a cursor that is not an object, has a non-positive or non-integer id, or carries another key is -32602", async () => {
    for (const cursor of [
      5,
      "5",
      null,
      [],
      {},
      { id: 0 },
      { id: -3 },
      { id: 1.5 },
      { id: "4" },
      { id: 4, calledAt: 1 },
    ]) {
      expect(await codeOf({ cursor })).toBe(-32602);
    }
  });

  test("a valid call returns { decisions, hasMore, nextCursor } and pages with nextCursor", async () => {
    const idx = indexWith(5);
    const first = await call(idx, { limit: 2 });
    expect(Object.keys(first).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "decisions",
      "hasMore",
      "nextCursor",
    ]);
    expect(first.decisions.map((d) => d.actionType)).toEqual(["t5", "t4"]);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toEqual({ id: first.decisions[1]?.auditId ?? -1 });
    const second = await call(idx, { limit: 2, cursor: first.nextCursor });
    expect(second.decisions.map((d) => d.actionType)).toEqual(["t3", "t2"]);
    const last = await call(idx, { limit: 2, cursor: second.nextCursor });
    expect(last.decisions.map((d) => d.actionType)).toEqual(["t1"]);
    expect(last.hasMore).toBe(false);
    expect(last.nextCursor).toBeNull();
  });

  test("the index-unavailable case is -32603", async () => {
    // Passed explicitly: `codeOf`'s default would substitute a seeded index for `undefined`.
    const out = call(undefined, {});
    await expect(out).rejects.toBeInstanceOf(AuditRpcError);
    await expect(out).rejects.toMatchObject({ rpcCode: -32603 });
  });
});

describe("requireAuditOwnerReader", () => {
  const method = "audit.someRead";
  const refusedKinds: ClientKind[] = ["mcp", "http", "chatops", "fleet", "push"];

  function refusal(fn: () => void): number | undefined {
    try {
      fn();
    } catch (e) {
      if (e instanceof AuditRpcError) {
        expect(e.message).toMatch(/^ERR_AUDIT_FORBIDDEN_CLIENT: audit\.someRead /);
        return e.rpcCode;
      }
      throw e;
    }
    return undefined;
  }

  for (const undeclared of ["refuse", "warn"] as const) {
    test(`${undeclared}: owner read kinds pass, declared non-owner kinds and an absent kind are refused, nothing is noted`, () => {
      const noted: string[] = [];
      const onUndeclaredRead = (m: string): void => {
        noted.push(m);
      };
      for (const kind of ["cli", "ui", "editor"] as const) {
        expect(
          refusal(() =>
            requireAuditOwnerReader(
              { index: undefined, callerKind: kind, onUndeclaredRead },
              method,
              undeclared,
            ),
          ),
        ).toBeUndefined();
      }
      for (const kind of refusedKinds) {
        expect(
          refusal(() =>
            requireAuditOwnerReader(
              { index: undefined, callerKind: kind, onUndeclaredRead },
              method,
              undeclared,
            ),
          ),
        ).toBe(-32000);
      }
      expect(
        refusal(() =>
          requireAuditOwnerReader({ index: undefined, onUndeclaredRead }, method, undeclared),
        ),
      ).toBe(-32000);
      expect(noted).toEqual([]);
    });
  }

  test("refuse: an undeclared (unknown) connection is refused and nothing is noted", () => {
    const noted: string[] = [];
    const ctx = {
      index: undefined,
      callerKind: "unknown" as const,
      onUndeclaredRead: (m: string): void => {
        noted.push(m);
      },
    };
    expect(refusal(() => requireAuditOwnerReader(ctx, method, "refuse"))).toBe(-32000);
    expect(noted).toEqual([]);
  });

  test("warn: an undeclared (unknown) connection is served and noted with the method", () => {
    const noted: string[] = [];
    const ctx = {
      index: undefined,
      callerKind: "unknown" as const,
      onUndeclaredRead: (m: string): void => {
        noted.push(m);
      },
    };
    expect(refusal(() => requireAuditOwnerReader(ctx, method, "warn"))).toBeUndefined();
    expect(noted).toEqual([method]);
    // With no hook wired, the read is still served.
    expect(
      refusal(() =>
        requireAuditOwnerReader({ index: undefined, callerKind: "unknown" }, method, "warn"),
      ),
    ).toBeUndefined();
  });
});

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { LocalIndex } from "../index/local-index.ts";
import { AuditRpcError, dispatchAuditRpc } from "../ipc/audit-rpc.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function seeded(): { db: Database; index: LocalIndex } {
  const db = new Database(":memory:");
  dbs.push(db);
  LocalIndex.ensureSchema(db);
  const index = new LocalIndex(db);
  index.recordAudit({
    actionType: "file.write",
    hitlStatus: "approved",
    actionJson: JSON.stringify({ answerSource: "human" }),
    timestamp: 10,
  });
  return { db, index };
}

type Outcome = { ok: unknown } | { err: string; code: number | undefined };

async function outcome(index: LocalIndex, params: unknown, kind?: ClientKind): Promise<Outcome> {
  try {
    const ctx = kind === undefined ? { index } : { index, callerKind: kind };
    const out = await dispatchAuditRpc("audit.consentHistory", params, ctx);
    return { ok: out.kind === "hit" ? out.value : "miss" };
  } catch (e) {
    return {
      err: e instanceof Error ? e.message : String(e),
      code: e instanceof AuditRpcError ? e.rpcCode : undefined,
    };
  }
}

function expectRefused(r: Outcome): void {
  expect("err" in r && r.err).toMatch(/ERR_AUDIT_FORBIDDEN_CLIENT/);
  expect("err" in r && r.err).toContain("audit.consentHistory");
  expect("code" in r && r.code).toBe(-32000);
}

const REFUSED_KINDS = ["unknown", "mcp", "http", "chatops", "fleet", "push"] as const;

describe("I63 audit.consentHistory", () => {
  test("editor, cli and ui are served audit.consentHistory", async () => {
    for (const kind of ["editor", "cli", "ui"] as const) {
      const r = await outcome(seeded().index, {}, kind);
      expect("ok" in r).toBe(true);
      const page = (r as { ok: { decisions: Array<{ actionType: string }> } }).ok;
      expect(page.decisions.map((d) => d.actionType)).toEqual(["file.write"]);
    }
  });

  test("unknown, mcp, http, chatops, fleet and push are refused with -32000 before the database is prepared against", async () => {
    for (const kind of REFUSED_KINDS) {
      const { db, index } = seeded();
      const query = spyOn(db, "query");
      const prepare = spyOn(db, "prepare");
      expectRefused(await outcome(index, {}, kind));
      expect(query).toHaveBeenCalledTimes(0);
      expect(prepare).toHaveBeenCalledTimes(0);
    }
  });

  test("an absent callerKind is refused the same way", async () => {
    const { db, index } = seeded();
    const query = spyOn(db, "query");
    const prepare = spyOn(db, "prepare");
    expectRefused(await outcome(index, {}));
    expect(query).toHaveBeenCalledTimes(0);
    expect(prepare).toHaveBeenCalledTimes(0);
  });

  test("a refused kind gets the kind error even with invalid params", async () => {
    for (const kind of REFUSED_KINDS) {
      expectRefused(await outcome(seeded().index, { limit: 0, bogus: true }, kind));
      expectRefused(await outcome(seeded().index, "not an object", kind));
    }
    expectRefused(await outcome(seeded().index, { limit: 0 }));
  });

  test("the kind check is the first statement of handleConsentHistory, before paramsObject", () => {
    const src = readFileSync(join(import.meta.dir, "..", "ipc", "audit-rpc.ts"), "utf8").replaceAll(
      "\r\n",
      "\n",
    );
    const head = src.indexOf("function handleConsentHistory(");
    expect(head).toBeGreaterThanOrEqual(0);
    const bodyStart = src.indexOf("{\n", head) + 2;
    const firstStatement = src.slice(bodyStart).trimStart();
    expect(firstStatement).toMatch(
      /^requireAuditOwnerReader\(ctx, "audit\.consentHistory", "refuse"\);\n/,
    );
    const body = src.slice(bodyStart, src.indexOf("\n}\n", bodyStart));
    expect(body.indexOf("requireAuditOwnerReader(")).toBeLessThan(body.indexOf("paramsObject("));
    expect(body.indexOf("paramsObject(")).toBeLessThan(body.indexOf("ensureIndex("));
  });
});

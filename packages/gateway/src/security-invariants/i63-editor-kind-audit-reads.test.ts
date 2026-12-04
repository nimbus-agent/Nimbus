import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalIndex } from "../index/local-index.ts";
import { AuditRpcError, dispatchAuditRpc } from "../ipc/audit-rpc.ts";
import { dispatchDiagnosticsRpc } from "../ipc/diagnostics-rpc.ts";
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

// ---- Task 4: the four payload-bearing reads, step 1 (an undeclared connection is served and warned) ----

const GATED_READS = ["audit.list", "audit.export", "audit.exportAll", "audit.toolCalls"] as const;
type GatedRead = (typeof GATED_READS)[number];
const VALID_PARAMS: Record<GatedRead, unknown> = {
  "audit.list": { limit: 10 },
  "audit.export": {},
  "audit.exportAll": {},
  "audit.toolCalls": {},
};
const INVALID_PARAMS: Record<GatedRead, unknown> = {
  "audit.list": { limit: "x" },
  "audit.export": "not an object",
  "audit.exportAll": "not an object",
  "audit.toolCalls": { limit: 0 },
};
const DECLARED_NON_OWNER = ["mcp", "http", "chatops", "fleet", "push"] as const;

type Read = { outcome: Outcome; noted: string[] };

async function read(
  index: LocalIndex,
  method: string,
  params: unknown,
  kind?: ClientKind,
): Promise<Read> {
  const noted: string[] = [];
  const onUndeclaredRead = (m: string): void => {
    noted.push(m);
  };
  const ctx =
    kind === undefined
      ? { index, onUndeclaredRead }
      : { index, callerKind: kind, onUndeclaredRead };
  try {
    const out = await dispatchAuditRpc(method, params, ctx);
    return { outcome: { ok: out.kind === "hit" ? out.value : "miss" }, noted };
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e);
    return { outcome: { err, code: e instanceof AuditRpcError ? e.rpcCode : undefined }, noted };
  }
}

function expectForbidden(r: Outcome, method: string): void {
  expect("err" in r && r.err).toStartWith(`ERR_AUDIT_FORBIDDEN_CLIENT: ${method} `);
  expect("code" in r && r.code).toBe(-32000);
}

describe("I63 the payload-bearing audit reads (step 1)", () => {
  for (const method of GATED_READS) {
    test(`${method}: editor, cli and ui are served`, async () => {
      const { index } = seeded();
      const asCli = await read(index, method, VALID_PARAMS[method], "cli");
      expect("ok" in asCli.outcome).toBe(true);
      for (const kind of ["editor", "ui"] as const) {
        const r = await read(index, method, VALID_PARAMS[method], kind);
        expect(r.outcome).toEqual(asCli.outcome);
        expect(r.noted).toEqual([]);
      }
      expect(asCli.noted).toEqual([]);
    });

    test(`${method}: mcp, http, chatops, fleet, push and an absent callerKind get -32000 ERR_AUDIT_FORBIDDEN_CLIENT before the database is prepared against, with no warning`, async () => {
      for (const kind of [...DECLARED_NON_OWNER, undefined]) {
        const { db, index } = seeded();
        const query = spyOn(db, "query");
        const prepare = spyOn(db, "prepare");
        const r = await read(index, method, VALID_PARAMS[method], kind);
        expectForbidden(r.outcome, method);
        expect(r.noted).toEqual([]);
        expect(query).toHaveBeenCalledTimes(0);
        expect(prepare).toHaveBeenCalledTimes(0);
      }
    });

    test(`${method}: unknown is served the same result and onUndeclaredRead is called with the method`, async () => {
      const { index } = seeded();
      const asCli = await read(index, method, VALID_PARAMS[method], "cli");
      const r = await read(index, method, VALID_PARAMS[method], "unknown");
      expect("ok" in r.outcome).toBe(true);
      expect(r.outcome).toEqual(asCli.outcome);
      expect(r.noted).toEqual([method]);
    });

    test(`${method}: a refused kind gets the kind error even with invalid params`, async () => {
      for (const kind of [...DECLARED_NON_OWNER, undefined]) {
        const r = await read(seeded().index, method, INVALID_PARAMS[method], kind);
        expectForbidden(r.outcome, method);
      }
    });
  }

  test("audit.consentHistory refuses unknown and calls no onUndeclaredRead", async () => {
    const r = await read(seeded().index, "audit.consentHistory", {}, "unknown");
    expectForbidden(r.outcome, "audit.consentHistory");
    expect(r.noted).toEqual([]);
  });

  test('for an owner, audit.list { limit: "x" } is served and audit.toolCalls { limit: 0 } is still -32602', async () => {
    expect("ok" in (await read(seeded().index, "audit.list", { limit: "x" }, "cli")).outcome).toBe(
      true,
    );
    const bad = await read(seeded().index, "audit.toolCalls", { limit: 0 }, "cli");
    expect("code" in bad.outcome && bad.outcome.code).toBe(-32602);
  });

  test("requireAuditOwnerReader is the first statement of handleAuditList, handleAuditExport and handleAuditToolCalls", () => {
    const src = readFileSync(join(import.meta.dir, "..", "ipc", "audit-rpc.ts"), "utf8").replaceAll(
      "\r\n",
      "\n",
    );
    const firsts: Array<[string, RegExp]> = [
      ["handleAuditList", /^requireAuditOwnerReader\(ctx, "audit\.list", "warn"\);\n/],
      ["handleAuditExport", /^requireAuditOwnerReader\(ctx, method, "warn"\);\n/],
      ["handleAuditToolCalls", /^requireAuditOwnerReader\(ctx, "audit\.toolCalls", "warn"\);\n/],
    ];
    for (const [fn, first] of firsts) {
      const head = src.indexOf(`function ${fn}(`);
      expect(head).toBeGreaterThanOrEqual(0);
      const bodyStart = src.indexOf("{\n", head) + 2;
      expect(src.slice(bodyStart).trimStart()).toMatch(first);
    }
    // Each export alias names itself, so the warning and the refusal say which method was asked.
    expect(src).toContain(`"audit.exportAll": (_p, c) => handleAuditExport("audit.exportAll", c),`);
    expect(src).toContain(`"audit.export": (_p, c) => handleAuditExport("audit.export", c),`);
    expect(src).toContain(`"audit.list": handleAuditList,`);
  });

  test("audit.verify and audit.getSummary still answer unknown and mcp; the three proof reads still refuse with -32001", async () => {
    for (const kind of ["unknown", "mcp"] as const) {
      for (const method of ["audit.verify", "audit.getSummary"]) {
        const r = await read(seeded().index, method, {}, kind);
        expect("ok" in r.outcome).toBe(true);
        expect(r.noted).toEqual([]);
      }
      const proofs: Array<[string, unknown]> = [
        ["audit.proveByProposer", {}],
        ["audit.listByDoor", { door: "agent" }],
        ["audit.replay", { id: "inc_0000000000000000" }],
      ];
      for (const [method, params] of proofs) {
        const r = await read(seeded().index, method, params, kind);
        expect("code" in r.outcome && r.outcome.code).toBe(-32001);
        expect(r.noted).toEqual([]);
      }
    }
  });

  test("server.ts has no audit.list arm and inline-handlers.ts no rpcAuditList", () => {
    const code = (file: string): string =>
      readFileSync(join(import.meta.dir, "..", "ipc", "server", file), "utf8")
        .replaceAll("\r\n", "\n")
        .replaceAll(/\/\*[\s\S]*?\*\//g, "")
        .replaceAll(/\/\/[^\n]*/g, "");
    const server = code("server.ts");
    expect(server).not.toContain('case "audit.list"');
    expect(server).not.toContain("rpcAuditList");
    expect(code("inline-handlers.ts")).not.toContain("rpcAuditList");
    // The warning state is per connection and goes with it: forgotten beside the kind store.
    expect(server).toMatch(/clientKinds\.forget\(cid\);\n\s*undeclaredAuditReads\.forget\(cid\);/);
    expect(server).toContain("noteUndeclaredAuditRead: (clientId: string, method: string) =>");
  });
});

describe("I63 diag.snapshot's audit tail carries no payload, for any caller", () => {
  test("the tail rows hold exactly id, actionType, hitlStatus and timestamp, and no actionJson", async () => {
    const sentinel = "i63-diag-tail-sentinel";
    const { index } = seeded();
    index.recordAudit({
      actionType: "email.send",
      hitlStatus: "approved",
      actionJson: JSON.stringify({ body: sentinel }),
      timestamp: 20,
    });
    const dir = tmpdir();
    const out = await dispatchDiagnosticsRpc("diag.snapshot", null, {
      dataDir: dir,
      configDir: dir,
      consent: { pendingCount: () => 0 } as never,
      gatewayVersion: "0.0.0-test",
      startedAtMs: 0,
      localIndex: index,
    });
    const value = (out as { value: { auditLogTail: Array<Record<string, unknown>> } }).value;
    expect(value.auditLogTail.length).toBeGreaterThan(0);
    for (const row of value.auditLogTail) {
      expect(Object.keys(row).toSorted((a, b) => a.localeCompare(b))).toEqual([
        "actionType",
        "hitlStatus",
        "id",
        "timestamp",
      ]);
    }
    expect(JSON.stringify(value)).not.toContain(sentinel);
  });

  test("diag.snapshot builds the tail through the diagAuditTailRow allowlist", () => {
    // Comments stripped from both files: a commented-out line must not satisfy the pin, and
    // the tail's doc comment names actionJson to say it is left out.
    const code = (file: string): string =>
      readFileSync(join(import.meta.dir, "..", "ipc", file), "utf8")
        .replaceAll("\r\n", "\n")
        .replaceAll(/\/\*[\s\S]*?\*\//g, "")
        .replaceAll(/\/\/[^\n]*/g, "");
    expect(code("diagnostics-rpc.ts")).toContain(
      "auditLogTail: requireLocalIndex(ctx).listAudit(10).map(diagAuditTailRow),",
    );
    const tail = code("diag-audit-tail.ts");
    expect(tail).toContain("id: entry.id,");
    expect(tail).not.toMatch(/actionJson|\.\.\.entry|delete /);
  });
});

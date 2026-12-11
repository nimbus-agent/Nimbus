import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { LocalIndex } from "../index/local-index.ts";
import { openMigratedDb } from "../index/migrated-db-template.ts";
import { diagAuditTailRow } from "./diag-audit-tail.ts";
import { type DiagnosticsRpcContext, dispatchDiagnosticsRpc } from "./diagnostics-rpc.ts";

const SENTINEL = "diag-tail-sentinel-7f3a91";
const dbs: Database[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function ctxWithSentinelRow(): DiagnosticsRpcContext {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-diag-tail-"));
  dirs.push(dir);
  const db = openMigratedDb(join(dir, "nimbus.db"));
  dbs.push(db);
  const localIndex = new LocalIndex(db);
  localIndex.recordAudit({
    actionType: "email.send",
    hitlStatus: "approved",
    actionJson: JSON.stringify({ body: SENTINEL, answerSource: "human" }),
    timestamp: 1_700_000_000_000,
  });
  return {
    dataDir: dir,
    configDir: dir,
    consent: { pendingCount: () => 0 } as never,
    gatewayVersion: "0.0.0-test",
    startedAtMs: Date.now(),
    localIndex,
  };
}

describe("diag.snapshot's audit tail", () => {
  test("each row has exactly id, actionType, hitlStatus and timestamp, and the payload never appears", async () => {
    const out = await dispatchDiagnosticsRpc("diag.snapshot", null, ctxWithSentinelRow());
    expect(out.kind).toBe("hit");
    const value = (out as { value: { auditLogTail: Array<Record<string, unknown>> } }).value;
    expect(value.auditLogTail).toHaveLength(1);
    const row = value.auditLogTail[0] ?? {};
    expect(Object.keys(row).toSorted((a, b) => a.localeCompare(b))).toEqual([
      "actionType",
      "hitlStatus",
      "id",
      "timestamp",
    ]);
    expect(row).toMatchObject({
      actionType: "email.send",
      hitlStatus: "approved",
      timestamp: 1_700_000_000_000,
    });
    expect(JSON.stringify(value)).not.toContain(SENTINEL);
  });

  test("the projection is an allowlist: an extra field on the entry is not carried", () => {
    const entry = {
      id: 3,
      actionType: "file.write",
      hitlStatus: "rejected" as const,
      actionJson: SENTINEL,
      timestamp: 5,
      futureColumn: SENTINEL,
    };
    expect(diagAuditTailRow(entry)).toEqual({
      id: 3,
      actionType: "file.write",
      hitlStatus: "rejected",
      timestamp: 5,
    });
  });
});

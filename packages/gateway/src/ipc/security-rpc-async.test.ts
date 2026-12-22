/**
 * The secret scan acknowledges before it scans, yields while it scans, can be cancelled, runs one at
 * a time, and can be scoped to a folder (Gateway asks from the VS Code extension, 2026-12-22).
 */
import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { openSeededInMemoryDb } from "../../test/helpers/migrated-db-seed.ts";
import { awaitSecurityScanJob, dispatchSecurityRpc, runSecurityScan } from "./security-rpc.ts";

const AWS = "AKIAIOSFODNN7EXAMPLE";

function seed(
  db: Database,
  id: string,
  service: string,
  metadata: object,
  body = `k='${AWS}'`,
): void {
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, body_preview, url, canonical_url,
       modified_at, author_id, metadata, synced_at, pinned)
     VALUES (?, ?, 'code_symbol', ?, 't', ?, NULL, NULL, 1, NULL, ?, 1, 0)`,
    [id, service, id, body, JSON.stringify(metadata)],
  );
}

function auditTypes(db: Database): Array<{ action_type: string; action_json: string }> {
  return db
    .query(
      "SELECT action_type, action_json FROM audit_log WHERE action_type LIKE 'security.scan%' ORDER BY id",
    )
    .all() as never;
}

describe("acknowledge before scanning", () => {
  test("security.scan replies with a job id before any item is scanned or any event is sent", async () => {
    const db = openSeededInMemoryDb(32);
    seed(db, "filesystem:a", "filesystem", {});
    const events: string[] = [];
    const r = await dispatchSecurityRpc("security.scan", {}, { db, notify: (m) => events.push(m) });
    expect(events).toEqual([]);
    expect(auditTypes(db)).toEqual([]);
    await awaitSecurityScanJob((r as { value: { jobId: string } }).value.jobId);
    expect(events).toContain("security.scanDone");
  });

  test("a cancel sent right after the reply lands: the result is marked cancelled and audited as such", async () => {
    const db = openSeededInMemoryDb(32);
    seed(db, "filesystem:a", "filesystem", {});
    const done: Array<Record<string, unknown>> = [];
    const ctx = {
      db,
      notify: (m: string, p: Record<string, unknown>) => {
        if (m === "security.scanDone") done.push(p);
      },
    };
    const r = await dispatchSecurityRpc("security.scan", {}, ctx);
    const jobId = (r as { value: { jobId: string } }).value.jobId;
    const c = await dispatchSecurityRpc("security.scanCancel", { jobId }, ctx);
    expect(c).toEqual({ kind: "hit", value: { cancelled: true } });
    await awaitSecurityScanJob(jobId);
    expect(done[0]).toMatchObject({ cancelled: true, items_scanned: 0 });
    const rows = auditTypes(db);
    expect(rows.map((x) => x.action_type)).toEqual(["security.scan_cancelled"]);
    expect(JSON.parse(rows[0]?.action_json ?? "{}")).toMatchObject({ cancelled: true });
  });

  test("a finished scan is not cancelled, and is audited as completed", async () => {
    const db = openSeededInMemoryDb(32);
    seed(db, "filesystem:a", "filesystem", {});
    const v = await runSecurityScan(db, { nowMs: 1 });
    expect(v.cancelled).toBe(false);
    expect(auditTypes(db).map((x) => x.action_type)).toEqual(["security.scan_completed"]);
  });
});

describe("yielding while scanning", () => {
  test("an abort seen between slices stops the scan with what it had scanned", async () => {
    const db = openSeededInMemoryDb(32);
    for (let i = 0; i < 5; i++) seed(db, `filesystem:${String(i)}`, "filesystem", {});
    const controller = new AbortController();
    let slices = 0;
    const v = await runSecurityScan(
      db,
      {
        nowMs: 1,
        sliceMs: 0,
        onSlice: () => {
          slices += 1;
          if (slices === 3) controller.abort();
        },
      },
      undefined,
      controller.signal,
    );
    expect(v.cancelled).toBe(true);
    expect(v.items_scanned).toBeGreaterThan(0);
    expect(v.items_scanned).toBeLessThan(5);
  });

  test("pages through more rows than one page, scanning each once", async () => {
    const db = openSeededInMemoryDb(32);
    for (let i = 0; i < 1_203; i++)
      seed(db, `filesystem:${String(i)}`, "filesystem", {}, "nothing here");
    const v = await runSecurityScan(db, { nowMs: 1 });
    expect(v.items_scanned).toBe(1_203);
  });
});

describe("one scan at a time", () => {
  test("a second scan while one runs is refused with ERR_SECURITY_SCAN_RUNNING; afterwards it may start", async () => {
    const db = openSeededInMemoryDb(32);
    const ctx = { db, notify: () => {} };
    const first = await dispatchSecurityRpc("security.scan", {}, ctx);
    await expect(dispatchSecurityRpc("security.scan", {}, ctx)).rejects.toThrow(
      /^ERR_SECURITY_SCAN_RUNNING: /,
    );
    await awaitSecurityScanJob((first as { value: { jobId: string } }).value.jobId);
    const again = await dispatchSecurityRpc("security.scan", {}, ctx);
    await awaitSecurityScanJob((again as { value: { jobId: string } }).value.jobId);
  });
  test("the limit is per index: a scan of another index is not refused", async () => {
    const a = await dispatchSecurityRpc("security.scan", {}, { db: openSeededInMemoryDb(32) });
    const b = await dispatchSecurityRpc("security.scan", {}, { db: openSeededInMemoryDb(32) });
    const first = (a as { value: { jobId: string } }).value.jobId;
    const second = (b as { value: { jobId: string } }).value.jobId;
    expect(b).toMatchObject({ kind: "hit" });
    expect(second).not.toBe(first);
    await awaitSecurityScanJob(first);
    await awaitSecurityScanJob(second);
  });
});

describe("a scan scoped to a folder", () => {
  function seeded(): Database {
    const db = openSeededInMemoryDb(32);
    seed(db, "filesystem:in", "filesystem", {
      repoRoot: "/repo",
      file: "pkg/a.ts",
      excerptStartLine: 1,
    });
    seed(db, "filesystem:sibling", "filesystem", { repoRoot: "/repo", file: "pkg2/a.ts" });
    seed(db, "filesystem:out", "filesystem", { repoRoot: "/other", file: "pkg/a.ts" });
    seed(db, "slack:m", "slack", {});
    db.run(
      "INSERT INTO sync_state (connector_id, last_sync_at, next_sync_token, depth) VALUES ('gmail', 1, NULL, 'metadata_only')",
    );
    return db;
  }

  test("scans only the items inside the folder, counts only them, and echoes the root", async () => {
    const db = seeded();
    const totals: unknown[] = [];
    const v = await runSecurityScan(db, { nowMs: 1, root: "/repo/pkg", pathApi: "posix" }, (p) =>
      totals.push(p["total"]),
    );
    expect(v.findings.map((f) => f.item_id)).toEqual(["filesystem:in"]);
    expect(v.items_scanned).toBe(1);
    expect(totals.at(-1)).toBe(1);
    expect(v.root).toBe("/repo/pkg");
  });

  test("reports no other connector's metadata-only depth when scoped", async () => {
    const v = await runSecurityScan(seeded(), { nowMs: 1, root: "/repo/pkg", pathApi: "posix" });
    expect(v.skipped_connectors).toEqual([]);
    expect(v.items_skipped_depth).toBe(0);
  });

  test("an unscoped scan has no root key", async () => {
    const v = await runSecurityScan(seeded(), { nowMs: 1 });
    expect("root" in v).toBe(false);
  });

  test("security.scan refuses an invalid root with -32602 before starting a job", async () => {
    const db = seeded();
    for (const root of ["relative/path", "", 7]) {
      await expect(dispatchSecurityRpc("security.scan", { root }, { db })).rejects.toMatchObject({
        rpcCode: -32602,
      });
    }
    expect(auditTypes(db)).toEqual([]);
  });
});

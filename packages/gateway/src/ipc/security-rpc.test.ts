import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSeededInMemoryDb } from "../../test/helpers/migrated-db-seed.ts";
import {
  awaitSecurityScanJob,
  dispatchSecurityRpc,
  runSecurityScan,
  type SecurityScanResult,
} from "./security-rpc.ts";
import { seedItem, seedSyncState, TARGET_SCHEMA } from "./testing/security-rpc.test-helpers.ts";

function scan(db: Database, over: Partial<Parameters<typeof runSecurityScan>[1]> = {}) {
  return runSecurityScan(db, { nowMs: 1, ...over });
}

describe("runSecurityScan — depth filtering", () => {
  let db: Database;
  beforeEach(() => {
    db = openSeededInMemoryDb(TARGET_SCHEMA);
  });

  test("items from summary-depth connectors are scanned", async () => {
    seedSyncState(db, "filesystem", "summary");
    seedItem(db, {
      id: "filesystem:src/a.ts",
      service: "filesystem",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    const v = await scan(db);
    expect(v.findings_count).toBe(1);
    expect(v.items_scanned).toBe(1);
    expect(v.skipped_connectors).toEqual([]);
  });

  test("items from full-depth connectors are scanned", async () => {
    seedSyncState(db, "obsidian", "full");
    seedItem(db, {
      id: "obsidian:note-a",
      service: "obsidian",
      body_preview: "key: ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    });
    expect((await scan(db)).findings_count).toBe(1);
  });

  test("metadata_only connectors are excluded and reported", async () => {
    seedSyncState(db, "gmail", "metadata_only");
    seedItem(db, {
      id: "gmail:m-1",
      service: "gmail",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    const v = await scan(db);
    expect(v.findings_count).toBe(0);
    expect(v.items_scanned).toBe(0);
    expect(v.items_skipped_depth).toBe(1);
    expect(v.skipped_connectors).toEqual([{ service: "gmail", depth: "metadata_only" }]);
  });

  test("metadata_only connector with ZERO items is still reported", async () => {
    seedSyncState(db, "gmail", "metadata_only");
    const v = await scan(db);
    expect(v.items_skipped_depth).toBe(0);
    expect(v.skipped_connectors).toEqual([{ service: "gmail", depth: "metadata_only" }]);
  });

  test("connectors with no sync_state row default to summary (included)", async () => {
    seedItem(db, {
      id: "filesystem:src/a.ts",
      service: "filesystem",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    expect((await scan(db)).findings_count).toBe(1);
  });
});

describe("runSecurityScan — audit row", () => {
  test("writes exactly one security.scan_completed row with counts, no secret", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    seedSyncState(db, "filesystem", "summary");
    seedItem(db, {
      id: "filesystem:src/a.ts",
      service: "filesystem",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    await runSecurityScan(db, { nowMs: 1_747_000_000_000 });
    const audits = db
      .query(`SELECT hitl_status, action_json FROM audit_log WHERE action_type = ?`)
      .all("security.scan_completed") as Array<{ hitl_status: string; action_json: string }>;
    expect(audits).toHaveLength(1);
    expect(audits[0]!.hitl_status).toBe("not_required");
    const payload = JSON.parse(audits[0]!.action_json) as Record<string, unknown>;
    expect(payload["items_scanned"]).toBe(1);
    expect(payload["findings_count"]).toBe(1);
    expect(payload["muted_count"]).toBe(0);
    expect(audits[0]!.action_json).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });
});

describe("runSecurityScan — v2 fields", () => {
  let db: Database;
  beforeEach(() => {
    db = openSeededInMemoryDb(TARGET_SCHEMA);
    seedSyncState(db, "filesystem", "summary");
  });

  test("findings carry a fingerprint", async () => {
    seedItem(db, {
      id: "filesystem:src/a.ts",
      service: "filesystem",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    const v = await scan(db);
    expect(v.findings[0]?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  test("--service filter scopes the scan to one service", async () => {
    seedSyncState(db, "obsidian", "summary");
    seedItem(db, {
      id: "filesystem:src/a.ts",
      service: "filesystem",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    seedItem(db, {
      id: "obsidian:n",
      service: "obsidian",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    const all = await scan(db);
    expect(all.items_scanned).toBe(2);
    const scoped = await scan(db, { service: "obsidian" });
    expect(scoped.items_scanned).toBe(1);
    expect(scoped.findings[0]?.service).toBe("obsidian");
  });

  test("attaches indexed blame to a code_symbol finding", async () => {
    seedItem(db, {
      id: "filesystem:sym:r:src/a.ts:foo:function",
      service: "filesystem",
      type: "code_symbol",
      external_id: "sym:r:src/a.ts:foo:function",
      body_preview: "src/a.ts\nconst K = 'AKIAIOSFODNN7EXAMPLE'",
      metadata: JSON.stringify({ file: "src/a.ts", repoRoot: "/r", excerptStartLine: 10 }),
    });
    db.run(
      `INSERT INTO git_blame_line (repo_root, file_path, line_no, commit_sha, author_name, author_email, author_time_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ["/r", "src/a.ts", 10, "cafef00d", "Ada", "ada@x.dev", 5],
    );
    const v = await scan(db);
    expect(v.findings[0]?.blame?.commit_sha).toBe("cafef00d");
    expect(v.findings[0]?.blame?.author_email).toBe("ada@x.dev");
  });

  test("a configured allowlist fingerprint is muted", async () => {
    seedItem(db, {
      id: "filesystem:src/a.ts",
      service: "filesystem",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    const open = await scan(db);
    const fp = open.findings[0]!.fingerprint;
    const dir = mkdtempSync(join(tmpdir(), "nimbus-sec-"));
    writeFileSync(join(dir, "nimbus.toml"), `[[security.allowlist]]\nfingerprint = "${fp}"\n`);
    const muted = await scan(db, { configDir: dir });
    expect(muted.findings_count).toBe(0);
    expect(muted.muted_count).toBe(1);
  });
});

describe("dispatchSecurityRpc — long-running job", () => {
  test("non-security method returns miss", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    const r = await dispatchSecurityRpc("metrics.dora", {}, { db });
    expect(r.kind).toBe("miss");
  });

  test("security.scan returns a jobId and emits scanDone with findings", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    seedSyncState(db, "filesystem", "summary");
    seedItem(db, {
      id: "filesystem:src/a.ts",
      service: "filesystem",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    const events: Array<{ m: string; p: Record<string, unknown> }> = [];
    const r = await dispatchSecurityRpc(
      "security.scan",
      {},
      { db, nowMs: () => 1, notify: (m, p) => events.push({ m, p }) },
    );
    if (r.kind !== "hit") throw new Error("expected hit");
    const jobId = (r.value as { jobId: string }).jobId;
    expect(typeof jobId).toBe("string");
    await awaitSecurityScanJob(jobId);
    const done = events.find((e) => e.m === "security.scanDone");
    expect(done).toBeDefined();
    const findings = done!.p["findings"] as Array<{ fingerprint: string }>;
    expect(findings).toHaveLength(1);
    expect(findings[0]?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  test("security.scanCancel returns cancelled flag", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    const r = await dispatchSecurityRpc("security.scanCancel", { jobId: "nope" }, { db });
    if (r.kind !== "hit") throw new Error("expected hit");
    expect((r.value as { cancelled: boolean }).cancelled).toBe(false);
  });

  test("security.scanCancel without jobId throws", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    await expect(dispatchSecurityRpc("security.scanCancel", {}, { db })).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Branch-coverage additions (True Coverage Program, Sub-project B3b)
// ---------------------------------------------------------------------------

describe("blameResolverFor — metadata guard branches", () => {
  // line 126: metadata present but lacks repoRoot/file fields
  // absoluteLineFor succeeds (excerptStartLine present, offset past header),
  // resolveBlame is invoked, blameResolverFor inner fn hits the
  // `typeof repoRoot !== "string" || typeof file !== "string"` TRUE branch → returns null.
  test("blame resolver returns null when metadata has no repoRoot/file", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    seedSyncState(db, "filesystem", "summary");
    seedItem(db, {
      id: "filesystem:sym:r:src/a.ts:foo:function",
      service: "filesystem",
      type: "code_symbol",
      external_id: "sym:r:src/a.ts:foo:function",
      // metadata has excerptStartLine (needed for absoluteLineFor in scan.ts to succeed)
      // but deliberately omits repoRoot and file → hits line 126 TRUE in blameResolverFor
      metadata: JSON.stringify({ excerptStartLine: 1 }),
      body_preview: "src/a.ts\nconst K = 'AKIAIOSFODNN7EXAMPLE'",
    });
    const v = await runSecurityScan(db, { nowMs: 1 });
    // finding IS produced but blame is null because repoRoot/file are missing
    expect(v.findings_count).toBe(1);
    expect(v.findings[0]!.blame).toBeNull();
  });

  // line 117: item.metadata === null → resolveBlame inner fn returns null immediately.
  // NOTE: this branch is NOT reachable through runSecurityScan / scanItemsForSecrets
  // because absoluteLineFor() in scan.ts also checks `item.metadata === null` and returns
  // null first, so resolveBlame is never called for null-metadata items.
  // Flagged as Sub-project D candidate (unreachable defensive guard).
});

describe("runSecurityScan — early abort on pre-aborted signal", () => {
  // line 193: `if (signal?.aborted === true) break` TRUE arm
  test("pre-aborted signal stops scan before processing any item", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    seedSyncState(db, "filesystem", "summary");
    seedItem(db, {
      id: "filesystem:src/a.ts",
      service: "filesystem",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    const signal = AbortSignal.abort();
    const v = await runSecurityScan(db, { nowMs: 1 }, undefined, signal);
    // signal was already aborted → loop breaks on first iteration → 0 items scanned
    expect(v.items_scanned).toBe(0);
    expect(v.findings_count).toBe(0);
  });
});

describe("runSecurityScan — progress callback", () => {
  // line 227: final `if (progress !== undefined) progress(...)` — covers the callback path
  // (the every-200 arm at line 198 is impractical to hit without seeding 200 items;
  // see Sub-project D candidate note below)
  test("progress callback receives a final progress event with correct totals", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    seedSyncState(db, "filesystem", "summary");
    seedItem(db, {
      id: "filesystem:src/a.ts",
      service: "filesystem",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    const events: Array<Record<string, unknown>> = [];
    const v = await runSecurityScan(db, { nowMs: 1 }, (p) => events.push(p));
    // at least the final progress event (line 227) must have been emitted
    expect(events.length).toBeGreaterThanOrEqual(1);
    const last = events[events.length - 1]!;
    expect(last["scanned"]).toBe(v.items_scanned);
    expect(last["total"]).toBe(v.items_scanned);
  });

  // line 198 `items_scanned % 200 === 0` TRUE arm: requires seeding 200 items, which is
  // impractical for an in-memory unit test. Flagged as Sub-project D candidate.
});

describe("security.scanCancel — params guard branch", () => {
  // line 254: `params !== null && typeof params === "object"` FALSE arm (null params)
  // → rec is {} → jobId is not a string → throws SecurityRpcError
  test("scanCancel with null params throws params.jobId is required", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    await expect(dispatchSecurityRpc("security.scanCancel", null, { db })).rejects.toThrow(
      "params.jobId is required",
    );
  });

  // scanCancel happy path with a valid (but unknown) jobId → {cancelled: false}
  test("scanCancel with unknown jobId returns cancelled false", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    const r = await dispatchSecurityRpc(
      "security.scanCancel",
      { jobId: "secscan-unknown" },
      { db },
    );
    if (r.kind !== "hit") throw new Error("expected hit");
    expect((r.value as { cancelled: boolean }).cancelled).toBe(false);
  });
});

// Keep the exported result type referenced so it stays part of the module's surface.
export type _SecurityScanResultSurface = SecurityScanResult;

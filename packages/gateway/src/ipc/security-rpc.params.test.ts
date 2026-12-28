import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSeededInMemoryDb } from "../../test/helpers/migrated-db-seed.ts";
import { awaitSecurityScanJob, dispatchSecurityRpc } from "./security-rpc.ts";
import { seedItem, seedSyncState, TARGET_SCHEMA } from "./testing/security-rpc.test-helpers.ts";

describe("parseScanParams — null / array / non-object params", () => {
  // line 239: `params === null || typeof params !== "object" || Array.isArray(params)` TRUE
  test("null params → scan starts with no service/extended filter", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    const notifications: Array<{ m: string; p: Record<string, unknown> }> = [];
    const r = await dispatchSecurityRpc("security.scan", null, {
      db,
      nowMs: () => 1,
      notify: (m, p) => notifications.push({ m, p }),
    });
    if (r.kind !== "hit") throw new Error("expected hit");
    const jobId = (r.value as { jobId: string }).jobId;
    await awaitSecurityScanJob(jobId);
    const done = notifications.find((e) => e.m === "security.scanDone");
    expect(done).toBeDefined();
    // no items → scan completed cleanly
    expect(done!.p["items_scanned"]).toBe(0);
  });

  test("array params → scan starts with no service/extended filter (array is rejected)", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    const notifications: Array<{ m: string; p: Record<string, unknown> }> = [];
    const r = await dispatchSecurityRpc("security.scan", ["a", "b"], {
      db,
      nowMs: () => 1,
      notify: (m, p) => notifications.push({ m, p }),
    });
    if (r.kind !== "hit") throw new Error("expected hit");
    const jobId = (r.value as { jobId: string }).jobId;
    await awaitSecurityScanJob(jobId);
    const done = notifications.find((e) => e.m === "security.scanDone");
    expect(done).toBeDefined();
    expect(done!.p["items_scanned"]).toBe(0);
  });
});

describe("parseScanParams — service and extended field branches", () => {
  // line 242 TRUE arm: service is a non-empty string → opts.service is set
  test("service non-empty string is passed through to the scan options", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    seedSyncState(db, "github", "summary");
    seedSyncState(db, "obsidian", "summary");
    seedItem(db, {
      id: "github:pr-1",
      service: "github",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    seedItem(db, {
      id: "obsidian:note-1",
      service: "obsidian",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    const notifications: Array<{ m: string; p: Record<string, unknown> }> = [];
    const r = await dispatchSecurityRpc(
      "security.scan",
      { service: "github" },
      { db, nowMs: () => 1, notify: (m, p) => notifications.push({ m, p }) },
    );
    if (r.kind !== "hit") throw new Error("expected hit");
    const jobId = (r.value as { jobId: string }).jobId;
    await awaitSecurityScanJob(jobId);
    const done = notifications.find((e) => e.m === "security.scanDone");
    expect(done).toBeDefined();
    // only the github item should have been scanned
    expect(done!.p["items_scanned"]).toBe(1);
    const findings = done!.p["findings"] as Array<{ service: string }>;
    expect(findings[0]?.service).toBe("github");
  });

  // line 242 FALSE arm (service === ""): empty-string service is ignored → no service filter
  test("empty-string service is ignored — both items are scanned", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    seedSyncState(db, "github", "summary");
    seedSyncState(db, "obsidian", "summary");
    seedItem(db, {
      id: "github:pr-1",
      service: "github",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    seedItem(db, {
      id: "obsidian:note-1",
      service: "obsidian",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    const notifications: Array<{ m: string; p: Record<string, unknown> }> = [];
    const r = await dispatchSecurityRpc(
      "security.scan",
      { service: "" },
      { db, nowMs: () => 1, notify: (m, p) => notifications.push({ m, p }) },
    );
    if (r.kind !== "hit") throw new Error("expected hit");
    const jobId = (r.value as { jobId: string }).jobId;
    await awaitSecurityScanJob(jobId);
    const done = notifications.find((e) => e.m === "security.scanDone");
    expect(done).toBeDefined();
    // empty service → no filter → both items scanned
    expect(done!.p["items_scanned"]).toBe(2);
  });

  // line 243: extended === true → opts.extended is set
  test("extended: true is passed through to the scan options", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    const notifications: Array<{ m: string; p: Record<string, unknown> }> = [];
    const r = await dispatchSecurityRpc(
      "security.scan",
      { extended: true },
      { db, nowMs: () => 1, notify: (m, p) => notifications.push({ m, p }) },
    );
    if (r.kind !== "hit") throw new Error("expected hit");
    const jobId = (r.value as { jobId: string }).jobId;
    await awaitSecurityScanJob(jobId);
    const done = notifications.find((e) => e.m === "security.scanDone");
    expect(done).toBeDefined();
    // scan completed (no items → 0 scanned); the extended flag was accepted
    expect(done!.p["items_scanned"]).toBe(0);
  });
});

describe("dispatchSecurityRpc — conditional-spread defined arms (lines 267-269)", () => {
  // lines 267-269: the DEFINED arms of the three conditional spreads
  // (`configDir`, `service`, `extended`). Hit by passing all three in one call.
  test("configDir + service + extended are all forwarded into RunSecurityScanOptions", async () => {
    const db = openSeededInMemoryDb(TARGET_SCHEMA);
    seedSyncState(db, "github", "summary");
    seedItem(db, {
      id: "github:pr-99",
      service: "github",
      body_preview: "k='AKIAIOSFODNN7EXAMPLE'",
    });
    const dir = mkdtempSync(join(tmpdir(), "nimbus-sec-"));
    const notifications: Array<{ m: string; p: Record<string, unknown> }> = [];
    const r = await dispatchSecurityRpc(
      "security.scan",
      { service: "github", extended: true },
      {
        db,
        configDir: dir, // defined → configDir spread arm fires
        nowMs: () => 1,
        notify: (m, p) => notifications.push({ m, p }),
      },
    );
    if (r.kind !== "hit") throw new Error("expected hit");
    const jobId = (r.value as { jobId: string }).jobId;
    await awaitSecurityScanJob(jobId);
    const done = notifications.find((e) => e.m === "security.scanDone");
    expect(done).toBeDefined();
    // service filter applied → only the github item → 1 scanned
    expect(done!.p["items_scanned"]).toBe(1);
  });
});

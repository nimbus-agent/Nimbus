import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import {
  freshEgressDb,
  grepRepo,
  reachRunner,
  read,
} from "../../test/helpers/security-invariants.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";

describe("I29 — egress-ledger completeness over the executor chokepoint", () => {
  test("the pre-store credential probe appends one sync row BEFORE its request (connector.credentialProbe)", async () => {
    const { Database } = await import("bun:sqlite");
    const { LocalIndex } = await import("../index/local-index.ts");
    const { createMockVault } = await import("../vault/mock.ts");
    const { handleConnectorAuth } = await import("../ipc/connector-rpc-handlers/auth.ts");
    const db = new Database(":memory:");
    try {
      LocalIndex.ensureSchema(db);
      const count = (): number =>
        db
          .query<{ n: number }, []>(
            "SELECT COUNT(*) AS n FROM egress_ledger WHERE method = 'connector.credentialProbe'",
          )
          .get()?.n ?? 0;
      let atProbe = -1;
      await handleConnectorAuth({
        rec: { service: "github", token: "ghp_invariant" },
        vault: createMockVault(),
        localIndex: new LocalIndex(db),
        openUrl: async () => {},
        syncScheduler: undefined,
        connectorMesh: undefined,
        runCredentialProbe: async () => {
          atProbe = count();
          return { kind: "valid" };
        },
      });
      expect(atProbe).toBe(1);
      const src = await read("packages/gateway/src/ipc/connector-rpc-handlers/auth-verify.ts");
      expect(src).toMatch(/method: "connector\.credentialProbe"/);
    } finally {
      db.close();
    }
  });

  test("behavioural: an extension sync appends ONE sync.run row per run under its index id, and none while its credential is blank", async () => {
    const { insertExtensionRow } = await import("../automation/extension-store.ts");
    const { upsertRunGrant } = await import("../extensions/run-grant-store.ts");
    const { createExtensionCredentialsResolver } = await import(
      "../connectors/extension-sync/extension-identity.ts"
    );
    const { createExtensionSyncRegistrar } = await import("../platform/register-extension-sync.ts");
    const { SyncScheduler } = await import("../sync/scheduler.ts");
    const { ProviderRateLimiter } = await import("../sync/rate-limiter.ts");
    const { unboundSyncCapabilities } = await import("../sync/sync-capabilities.ts");
    const { createMemoryVault, openMemoryIndexDatabase } = await import(
      "../testing/bun-test-support.ts"
    );
    const pino = (await import("pino")).default;
    const db = openMemoryIndexDatabase();
    const vault = createMemoryVault();
    const manifest = {
      id: "i29.sync",
      version: "1.0.0",
      permissions: { network: [], filesystem: { read: [], write: [] } },
      updateChannel: "stable" as const,
      credentials: { token: { env: "I29_TOKEN" } },
      sync: { contract: "1" as const, intervalSeconds: 300, itemTypes: ["note"] },
    };
    insertExtensionRow(db, {
      id: "i29.sync",
      version: "1.0.0",
      install_path: join(tmpdir(), "i29-nowhere"),
      manifest_hash: "h",
      entry_hash: "e",
      installed_at: 1,
      last_verified_at: 1,
      tree_digest: "d",
    });
    upsertRunGrant(db, {
      extension_id: "i29.sync",
      service_id: "ext_i29_sync",
      version: "1.0.0",
      tree_digest: "d",
      permissions_json: JSON.stringify({ network: [], read: [], write: [] }),
      model_access: 0,
      approved_at: 1,
      credentials_json: JSON.stringify({
        token: { env: "I29_TOKEN", vaultKey: "ext.ext_i29_sync.token" },
      }),
    });
    const rows: Array<{ destination: string; sourceType: string; method: string }> = [];
    const sched = new SyncScheduler(
      {
        ...unboundSyncCapabilities(),
        db,
        vault,
        logger: pino({ level: "silent" }),
        rateLimiter: new ProviderRateLimiter(),
        sandboxCwd: tmpdir(),
        credentialFor: () => ({ credential: "personal" }),
        runTeamList: async () => [],
        depth: "full",
        extensionCredentialsFor: createExtensionCredentialsResolver(db, [], () => manifest),
      },
      undefined,
      { appendSyncEgress: (r) => rows.push(r) },
    );
    let calls = 0;
    try {
      createExtensionSyncRegistrar({
        db,
        vault,
        scheduler: sched,
        mesh: {
          callExtensionSyncTool: async () => {
            calls += 1;
            return {
              status: "ok",
              items: [
                { type: "note", externalId: `n${calls}`, title: "t", modifiedAt: 1, metadata: {} },
              ],
              cursor: `c${calls}`,
              hasMore: calls === 1,
            };
          },
        },
        sandbox: reachRunner(() => null),
        runtimeReadPaths: () => [],
        table: [],
        readManifest: () => manifest,
      }).refresh("i29.sync");
      await vault.set("ext.ext_i29_sync.token", "  ");
      await sched.forceSync("ext_i29_sync");
      expect({ rows: rows.length, calls }).toEqual({ rows: 0, calls: 0 });
      await vault.set("ext.ext_i29_sync.token", "tok");
      await sched.forceSync("ext_i29_sync");
      // Two pages, one run, one row.
      expect(calls).toBe(2);
      expect(rows).toEqual([
        { destination: "ext_i29_sync", sourceType: "sync", method: "sync.run" },
      ]);
    } finally {
      await sched.stop();
      db.close();
    }
  });

  // ---- Phase 28 AD4: the door and the proposer in BOTH ledgers ------------------------------------

  test("AD4: an outside agent's write and its before-state read name the SAME capture in both ledgers, and no hashed egress field holds the label", async () => {
    const { ToolExecutor, NO_POLICY_OVERLAY } = await import("../engine/executor.ts");
    const { createBeforeStateRunner, isBeforeReadActionType } = await import(
      "../engine/before-state.ts"
    );
    const { appendAuditEntry } = await import("../db/audit-chain.ts");
    const { makeEgressSink } = await import("../egress/egress-ledger.ts");
    const db = freshEgressDb();
    const captureId = `cap_${"5a".repeat(16)}`;
    const label = `a|b"cd${String.fromCodePoint(0x1f600)}|agent:cap_other`;
    const exec = new ToolExecutor(
      { requestApproval: async () => ({ approved: true, answerSource: "human" as const }) },
      { recordAudit: (e) => appendAuditEntry(db, e) },
      {
        dispatch: async (a) =>
          isBeforeReadActionType(a.type)
            ? {
                key: "NIM-1",
                fields: { summary: "s", status: { name: "Open" }, issuetype: { name: "Bug" } },
              }
            : { ok: true },
      },
      undefined,
      makeEgressSink(db),
      NO_POLICY_OVERLAY,
      () => "team",
      { beforeState: createBeforeStateRunner({ rows: CONNECTOR_WRITE_ROWS }) },
    );
    await exec.execute({
      type: "jira.comment.add",
      origin: "agent",
      proposer: {
        door: "agent",
        captureId,
        label,
        labelSource: "declared",
        summary: "s",
        createdAt: 0,
        expiresAt: 1,
      },
      payload: { mcpToolId: "jira_comment_add", input: { issueKey: "NIM-1", body: "hi" } },
    });
    const ledger = db
      .query("SELECT source_id, payload_summary FROM egress_ledger ORDER BY id")
      .all() as Array<{
      source_id: string;
      payload_summary: string;
    }>;
    expect(ledger.map((r) => r.source_id)).toEqual([`agent:${captureId}`, `agent:${captureId}`]);
    const audit = db.query("SELECT action_json FROM audit_log ORDER BY id").all() as Array<{
      action_json: string;
    }>;
    expect(audit).toHaveLength(2);
    for (const r of audit) expect(r.action_json).toContain(`"captureId":"${captureId}"`);
    // The label is only in the unhashed summary (cut) and the audit JSON; never in source_id.
    expect(ledger.some((r) => r.source_id.includes("|"))).toBe(false);
    db.close();
  });

  test("AD4: the egress entry is built BEFORE the audit row, so a malformed capture id writes neither (source pin on gateWithin)", async () => {
    const src = stripComments(await read("packages/gateway/src/engine/executor.ts"));
    const start = src.indexOf("private async gateWithin(");
    expect(start).toBeGreaterThan(0);
    const body = src.slice(start);
    const build = body.indexOf("const egressEntry = buildEgressEntry({");
    const audit = body.indexOf("this.audit.recordAudit({");
    const append = body.indexOf("this.egressSink.append(egressEntry);");
    expect(build).toBeGreaterThan(0);
    expect(build).toBeLessThan(audit);
    expect(audit).toBeLessThan(append);
    expect(src.split("...subStepAttribution(action, scope)").length - 1).toBe(3); // the sub-steps carry the parent
  });

  test("AD4: the audit projection copies exactly door, captureId, label and labelSource, by name, before the payload (static D49(c))", async () => {
    const src = stripComments(await read("packages/gateway/src/engine/executor/audit-shape.ts"));
    expect(src).toMatch(
      /proposer:\s*\{\s*door:\s*proposer\.door,\s*captureId:\s*proposer\.captureId,\s*label:\s*proposer\.label,\s*labelSource:\s*proposer\.labelSource,\s*\},\s*\.\.\.others,/,
    );
  });

  test("AD4: the agent: source prefix is written only by egress-record.ts and read only by the proof reader", async () => {
    expect(await grepRepo(/\bAGENT_SOURCE_PREFIX\b/)).toEqual([
      "packages/gateway/src/audit/agent-door-proof/ledger-scan.ts",
      "packages/gateway/src/egress/egress-record.ts",
    ]);
  });

  test("AD4: the two proof methods check the connection's kind first, off the LAN and off the renderer allowlist", async () => {
    const src = stripComments(await read("packages/gateway/src/ipc/audit-rpc.ts"));
    for (const fn of ["handleProveByProposer", "handleListByDoor"]) {
      const start = src.indexOf(`function ${fn}(`);
      expect(start).toBeGreaterThan(0);
      const body = src.slice(start, start + 400);
      expect(body.indexOf("requireProofCaller(ctx,")).toBeGreaterThan(0);
      expect(body.indexOf("requireProofCaller(ctx,")).toBeLessThan(
        body.indexOf("paramsObject(params,"),
      );
    }
    expect(src).toContain("!isOwnerReadKind(ctx.callerKind)"); // cli, ui or editor (I63)
    const rust = await read("packages/ui/src-tauri/src/gateway_bridge.rs");
    expect(rust).not.toMatch(/^\s*"audit\.(proveByProposer|listByDoor)",/m);
  });

  test("AD4: the submit and accept rows carry the label and the SUBMITTING connection's id inside their hashed JSON", async () => {
    const sink = "packages/gateway/src/mcp-sink/";
    const gate = stripComments(await read(`${sink}capture-gate/submit-support.ts`));
    expect(gate).toContain("connection: caller.clientId,");
    const act = stripComments(await read(`${sink}capture-act.ts`));
    expect(act).toContain('door: "agent",');
    expect(act).toContain("clientLabel: row.clientLabel,");
    expect(act).toContain("connection: row.sessionId,");
  });
});

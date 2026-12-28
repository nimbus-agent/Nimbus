import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { publisherKeyFingerprint, signTrustStatement } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { listExtensions } from "../../automation/extension-store.ts";
import { getConnectorHealth } from "../../connectors/health.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { loadSchedulerState, setPaused } from "../../sync/scheduler-store.ts";
import { readPublisherKey, writePublisherKey } from "../publisher-keys.ts";
import { getRunGrant } from "../run-grant-store.ts";
import { recordTrustStatements } from "../trust/trust-store.ts";
import {
  awaitingApprovalReason,
  type MigrationConsentPayload,
  migrationConsentViaGate,
} from "./migration-engine.ts";
import { getMigration, listMigrations } from "./migration-store.ts";
import {
  consentThat,
  EXT,
  LEGACY,
  LEGACY_KEY,
  reachRunner,
  setupMigrationEngineTests,
  TOKEN,
  thrownBy,
} from "./testing/migration-engine.test-helpers.ts";

const scene = setupMigrationEngineTests();
const { grantEnv, engine, onlyRow, stageRootOf } = scene;

describe("the consent payload", () => {
  async function payloadOn(
    platform: NodeJS.Platform,
    canConfine: string | null = null,
  ): Promise<MigrationConsentPayload> {
    const e = engine({
      env: grantEnv(platform),
      sandbox: reachRunner(() => canConfine, {
        platform: platform as "linux" | "darwin" | "win32",
      }),
    });
    await e.evaluate();
    const seen: MigrationConsentPayload[] = [];
    await e.accept(onlyRow().id, consentThat(false, seen)).catch(() => {});
    const p = seen[0];
    if (p === undefined) throw new Error("premise: the owner was asked");
    return p;
  }

  test("verbatim on Linux, with a sandbox that can confine", async () => {
    const p = await payloadOn("linux");
    const row = onlyRow();
    expect(p).toEqual({
      migrationId: row.id,
      extensionId: EXT,
      summary:
        "Fixture Reader moved out of the built-in set and is now an extension from the official Nimbus registry. Keep it? It needs the same access as before: network access to reader.example, your existing Fixture Reader token.",
      publisher: { id: "nimbus", fingerprint: publisherKeyFingerprint(scene.entry.publisherKey) },
      version: "1.0.0",
      network: "network access to reader.example",
      readTools:
        "Fixture Reader's live read tools now need your approval per call and are not offered to the model unless you run `nimbus extension approve com.example.reader --model`; questions are still answered from your index.",
      knownLoss:
        "A few rare items may not carry over: items dated before 1970, or whose metadata is larger than 64 KiB.",
      fromRenderer: false,
    });
  });

  // The audit row the executor gate actually writes is asserted over a real IPC connection in
  // `ipc/migration-accept-kind.test.ts`; this pins the engine half and that redaction keeps it.
  test("I46: fromRenderer records the caller's origin as given, and survives audit redaction", async () => {
    const e = engine();
    await e.evaluate();
    const seen: MigrationConsentPayload[] = [];
    await e.accept(onlyRow().id, consentThat(false, seen), { fromRenderer: true }).catch(() => {});
    expect(seen.map((p) => p.fromRenderer)).toEqual([true]);
    const { redactAuditPayload } = await import("../../audit/format-audit-payload.ts");
    expect(redactAuditPayload(seen[0], 8192)).toContain('"fromRenderer":true');
  });

  test("on Windows the network line does not claim a host restriction, and a sandbox refusal is named", async () => {
    const p = await payloadOn("win32", "the AppContainer helper is missing");
    const win =
      "any internet host, and a private-network host may fail (Windows cannot limit this to reader.example)";
    expect(p.network).toBe(win);
    expect(p.summary).toContain(win);
    expect(p.sandbox).toBe(
      "sync will stay paused until the sandbox is fixed: the AppContainer helper is missing",
    );
  });

  test("the migration prompt uses the live posture", async () => {
    const e = engine({
      env: grantEnv("linux"),
      sandbox: reachRunner(() => null, {
        platform: "linux",
        fullyActive: false,
        reason: "helper missing",
      }),
    });
    await e.evaluate();
    const seen: MigrationConsentPayload[] = [];
    await e.accept(onlyRow().id, consentThat(false, seen)).catch(() => {});
    expect(seen[0]?.network).toBe(
      "the whole network (this machine cannot limit it to reader.example: helper missing)",
    );
  });

  test("survives both redactors: no field name hides what the owner is asked", async () => {
    const { redactPayloadForConsentDisplay } = await import("../../engine/executor.ts");
    const { redactAuditPayload } = await import("../../audit/format-audit-payload.ts");
    const p = await payloadOn("linux");
    expect(JSON.stringify(redactPayloadForConsentDisplay(p))).not.toContain("[REDACTED]");
    expect(redactAuditPayload(p, 8192)).toContain(
      publisherKeyFingerprint(scene.entry.publisherKey),
    );
  });

  test("the Readwise wording of the paused reason is the brief's, verbatim", () => {
    expect(awaitingApprovalReason("Readwise", "abc")).toBe(
      "Readwise moved to an extension — run `nimbus connector migrate accept abc` or answer it on the Marketplace page of the desktop app (Pending migrations)",
    );
  });
});

describe("decline", () => {
  test("a refused transition surfaces as an error, keeps the stage, and does not pause or report success", async () => {
    const e = engine();
    await e.evaluate();
    const row = onlyRow();
    setPaused(scene.db, LEGACY, false);
    // Another writer wins the race: the store's guarded UPDATE changes nothing.
    scene.db.run(
      "CREATE TRIGGER refuse_decline BEFORE UPDATE ON connector_migration WHEN NEW.state = 'declined' BEGIN SELECT RAISE(IGNORE); END",
    );
    expect(() => e.decline(row.id)).toThrow(/ERR_EXTENSION_MIGRATION_NOT_PENDING/);
    expect(getMigration(scene.db, row.id)?.state).toBe("awaiting_approval");
    expect(existsSync(stageRootOf(row.id))).toBe(true);
    expect(loadSchedulerState(scene.db, LEGACY)?.paused).toBe(0);
  });

  test("decline keeps items and deletes stage", async () => {
    upsertIndexedItem(scene.db, {
      service: LEGACY,
      type: "highlight",
      externalId: "101",
      title: "kept",
      modifiedAt: 1,
      syncedAt: 1,
    });
    const e = engine();
    await e.evaluate();
    const row = onlyRow();
    const out = e.decline(row.id);
    expect(out.state).toBe("declined");
    expect(out.stagePath).toBeNull();
    expect(existsSync(stageRootOf(row.id))).toBe(false);
    expect(listExtensions(scene.db)).toEqual([]);
    const items = scene.db.query("SELECT id FROM item WHERE service = ?").all(LEGACY) as Array<{
      id: string;
    }>;
    expect(items.map((i) => i.id)).toEqual([`${LEGACY}:101`]);
    // Still off — and the paused reason no longer offers an accept that would now refuse.
    expect(getConnectorHealth(scene.db, LEGACY).state).toBe("paused");
    expect(getConnectorHealth(scene.db, LEGACY).lastError).not.toContain("migrate accept");
  });
});

describe("credentials never leak", () => {
  test("the token value is in no consent payload, row, error, log, health or audit text", async () => {
    const seen: MigrationConsentPayload[] = [];
    const errors: string[] = [];
    // A failure, a drift, a decline-free accept: every path that writes text.
    scene.offline = true;
    await engine().evaluate();
    scene.offline = false;
    await engine().evaluate();
    const e = engine({
      env: grantEnv("win32"),
      sandbox: reachRunner(() => "no helper", { platform: "win32" }),
    });
    await e.accept(onlyRow().id, consentThat(false, seen)).catch((err: unknown) => {
      errors.push(String(err));
    });
    await e.accept(onlyRow().id, consentThat(true, seen));
    await e.accept(onlyRow().id, consentThat(true, seen)).catch((err: unknown) => {
      errors.push(String(err));
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(errors).toHaveLength(2);
    const dump = [
      JSON.stringify(seen),
      JSON.stringify(listMigrations(scene.db)),
      errors.join("\n"),
      JSON.stringify(scene.logs),
      ...[
        "connector_migration",
        "sync_state",
        "connector_health_history",
        "scheduler_state",
        "audit_log",
        "extension_run_grant",
        "extension",
      ].map((t) => JSON.stringify(scene.db.query(`SELECT * FROM ${t}`).all())),
    ].join("\n");
    expect(dump).not.toContain(TOKEN);
    // The legacy Vault KEY is not shown in the prompt either — only "your existing … token".
    expect(JSON.stringify(seen)).not.toContain(LEGACY_KEY);
  });
});

describe("Task 7.4 (C11): accept re-checks the Vault's publisher key before the prompt", () => {
  test("accept refuses a Vault publisher-key conflict before consent; Vault unchanged", async () => {
    const e = engine();
    await e.evaluate();
    const id = onlyRow().id;
    // Between prepare and accept the Vault learned a different key for publisher "nimbus".
    const other = new Uint8Array(32).fill(5);
    await writePublisherKey(scene.vault, "nimbus", other);
    const seen: MigrationConsentPayload[] = [];
    const err = await thrownBy(() => e.accept(id, consentThat(true, seen)));
    expect(err?.message).toBe(
      'ERR_EXTENSION_MIGRATION_FAILED: the Vault already holds a different key for publisher "nimbus"; refusing to replace it',
    );
    expect(seen).toEqual([]);
    expect(listExtensions(scene.db)).toEqual([]);
    expect(getRunGrant(scene.db, EXT)).toBeNull();
    expect(Buffer.from((await readPublisherKey(scene.vault, "nimbus")) ?? []).equals(other)).toBe(
      true,
    );
    expect(getMigration(scene.db, id)?.state).toBe("failed");
  });

  test("a key the publisher rotated to from the Vault's key is no conflict (spec R5)", async () => {
    const e = engine();
    await e.evaluate();
    const oldSeed = Uint8Array.from({ length: 32 }, (_, i) => i + 77);
    const oldKey = Buffer.from(nacl.sign.keyPair.fromSeed(oldSeed).publicKey);
    await writePublisherKey(scene.vault, "nimbus", oldKey);
    const rotation = await signTrustStatement(
      {
        kind: "key.rotate",
        issuedAt: "2026-10-26T12:00:00Z",
        signerKey: oldKey.toString("base64"),
        publisherId: "nimbus",
        fromKey: oldKey.toString("base64"),
        toKey: scene.entry.publisherKey,
      },
      oldSeed,
    );
    const feedRoot = Buffer.from(new Uint8Array(32).fill(9)).toString("base64");
    recordTrustStatements(scene.db, [rotation], { kind: "feed", nimbusRootKey: feedRoot }, 1);
    expect((await e.accept(onlyRow().id, consentThat(true, []))).state).toBe("approved");
  });

  test("the same key already in the Vault is no conflict", async () => {
    const e = engine();
    await e.evaluate();
    await writePublisherKey(scene.vault, "nimbus", Buffer.from(scene.entry.publisherKey, "base64"));
    expect((await e.accept(onlyRow().id, consentThat(true, []))).state).toBe("approved");
  });

  test("M3: a conflicting key the Vault learns while the prompt is open fails after consent, nothing installed", async () => {
    const e = engine();
    await e.evaluate();
    const id = onlyRow().id;
    const other = new Uint8Array(32).fill(6);
    const seen: MigrationConsentPayload[] = [];
    const err = await thrownBy(() =>
      e.accept(id, async (p) => {
        seen.push(p);
        await writePublisherKey(scene.vault, "nimbus", other);
        return true;
      }),
    );
    expect(err?.message).toBe(
      'ERR_EXTENSION_MIGRATION_FAILED: the Vault already holds a different key for publisher "nimbus"; refusing to replace it',
    );
    expect(seen).toHaveLength(1);
    expect(listExtensions(scene.db)).toEqual([]);
    expect(getRunGrant(scene.db, EXT)).toBeNull();
    expect(Buffer.from((await readPublisherKey(scene.vault, "nimbus")) ?? []).equals(other)).toBe(
      true,
    );
    expect(getMigration(scene.db, id)?.state).toBe("failed");
  });
});

describe("migrationConsentViaGate", () => {
  test("asks the gate under extension.migrate with a copy of the payload and returns its answer", async () => {
    const asked: { type: string; payload: Record<string, unknown> }[] = [];
    const consent = migrationConsentViaGate(async (action) => {
      asked.push(action as { type: string; payload: Record<string, unknown> });
      return false;
    });
    const payload: MigrationConsentPayload = {
      migrationId: "m1",
      extensionId: "com.example.x",
      summary: "s",
      publisher: { id: "p", fingerprint: "fp" },
      version: "1.0.0",
      network: "none",
      readTools: "none",
      knownLoss: "none",
      fromRenderer: false,
    };
    expect(await consent(payload)).toBe(false);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.type).toBe("extension.migrate");
    expect(asked[0]?.payload).toEqual({ ...payload });
    expect(asked[0]?.payload).not.toBe(payload);
  });
});

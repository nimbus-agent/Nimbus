import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import { artifactDigest, canonicalArtifactBytes } from "../toolgen-artifact.ts";
import { signArtifact } from "../toolgen-keypair.ts";
import { insertSavedTool } from "../toolgen-saved-repo.ts";
import { writeSavedTool } from "../toolgen-saved-store.ts";
import { emitToolScript } from "../toolgen-stub.ts";
import type { GeneratedToolArtifact } from "../toolgen-types.ts";

/** Minimal in-memory `NimbusVault` fake — no real Vault/OS keychain involved. */
export class FakeVault implements NimbusVault {
  private readonly store = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async listKeys(prefix?: string): Promise<string[]> {
    return [...this.store.keys()].filter((k) => !prefix || k.startsWith(prefix));
  }
}

export function fakeLogger(): {
  logger: { warn: (...a: unknown[]) => void; info: (...a: unknown[]) => void };
  warnCalls: unknown[][];
  infoCalls: unknown[][];
} {
  const warnCalls: unknown[][] = [];
  const infoCalls: unknown[][] = [];
  return {
    logger: {
      warn: (...a: unknown[]) => void warnCalls.push(a),
      info: (...a: unknown[]) => void infoCalls.push(a),
    },
    warnCalls,
    infoCalls,
  };
}

export function migratedDb(): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  return db;
}

export function tmpConfigDir(): string {
  return mkdtempSync(join(tmpdir(), "nimbus-toolgen-boot-reconcile-"));
}

export function artifact(
  toolId: string,
  overrides: Partial<GeneratedToolArtifact> = {},
): GeneratedToolArtifact {
  return {
    toolId,
    toolName: `generated_${toolId}`,
    description: "list open PRs",
    body: "export async function run() { return 1; }",
    approvedHosts: ["api.example.com"],
    credentialHosts: [],
    manifest: {
      id: `toolgen.${toolId}`,
      version: "0.0.0",
      permissions: { network: [], filesystem: { read: [], write: [] } },
      updateChannel: "stable",
    },
    inputSchema: { type: "object", properties: {} },
    ...overrides,
  };
}

/**
 * Signs, writes and rows a saved tool exactly the way `saveGeneratedTool` (the real approval path)
 * does — sign, write the three files, THEN insert the row — without pulling in the full save-gate
 * HITL deps (registry/config/enforced/requestApproval), which this test has no need to drive.
 */
export async function createSavedTool(
  db: Database,
  configDir: string,
  vault: NimbusVault,
  toolId: string,
  overrides: Partial<GeneratedToolArtifact> = {},
): Promise<void> {
  const art = artifact(toolId, overrides);
  const canonicalJson = canonicalArtifactBytes(art);
  const digest = artifactDigest(art);
  const { sigB64, pubkeyB64 } = await signArtifact(vault, canonicalJson);
  const script = emitToolScript(art);
  await writeSavedTool(configDir, toolId, { canonicalJson, sigB64, script });
  insertSavedTool(db, {
    toolId,
    toolName: art.toolName,
    description: art.description,
    artifactJson: canonicalJson,
    artifactDigest: digest,
    signature: sigB64,
    pubkey: pubkeyB64,
    approvedAt: 1,
    savedAt: 1,
    lastLoadedAt: null,
    disabledReason: null,
  });
}

/**
 * The capability ENABLED, which is what every pre-existing test in this file assumes. Spread into
 * deps rather than defaulted inside `reconcileSavedTools`, because the production posture is
 * fail-closed: a caller that forgets `config`/`enforced` must not get an enabled pass, so the
 * fields are REQUIRED in the type and every construction site says which state it is testing.
 */
export function enabledCapability() {
  return {
    config: { enabled: true },
    enforced: { capabilitiesDisabled: new Set<string>() },
  };
}

export function deps(db: Database, configDir: string, vault: NimbusVault) {
  const { logger } = fakeLogger();
  return { db, configDir, vault, logger, ...enabledCapability() };
}

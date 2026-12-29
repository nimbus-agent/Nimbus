import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_NIMBUS_TOOL_GENERATION_TOML } from "../../config/nimbus-toml.ts";
import { CURRENT_SCHEMA_VERSION } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import {
  ToolgenConsentBroker,
  ToolgenSaveConsentBroker,
} from "../../toolgen/toolgen-consent-broker.ts";
import { deleteCredentialsForTool } from "../../toolgen/toolgen-credentials.ts";
import type { ToolgenGateDeps } from "../../toolgen/toolgen-gate.ts";
import type { SavedToolEnvelope } from "../../toolgen/toolgen-registry.ts";
import { ToolgenRegistry } from "../../toolgen/toolgen-registry.ts";
import type { ToolgenSaveDeps } from "../../toolgen/toolgen-save-gate.ts";
import { getSavedTool, insertSavedTool } from "../../toolgen/toolgen-saved-repo.ts";
import { removeSavedTool } from "../../toolgen/toolgen-saved-store.ts";
import type { ToolgenEnvelope } from "../../toolgen/toolgen-types.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { ToolgenCallCtx } from "../toolgen-rpc.ts";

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

/**
 * The `-32602` a missing or non-string `key` is refused with — by NAME, so a test that leaves out
 * one field cannot pass on a refusal of a different field, or on some later failure entirely.
 */
export function invalidParams(key: string): { rpcCode: number; message: string } {
  return { rpcCode: -32602, message: `ERR_INVALID_PARAMS: ${key} (non-empty string) required` };
}

export function makeEnvelope(toolId: string, sessionId: string): ToolgenEnvelope {
  return {
    sessionId,
    scriptPath: "/tmp/tg/index.ts",
    approvedAt: 1,
    artifact: {
      toolId,
      toolName: toolId,
      description: "d",
      body: "return 1;",
      approvedHosts: ["api.example.com"],
      credentialHosts: [],
      manifest: {
        id: `toolgen.${toolId}`,
        version: "0.0.0",
        permissions: { network: [], filesystem: { read: [], write: [] } },
        updateChannel: "stable",
      },
      inputSchema: { type: "object", properties: {} },
    },
  };
}

/** A HEALTHY saved (persisted) tool, as the registry's `#saved` collection holds it. */
export function makeSavedEnvelope(
  toolId: string,
  opts: { credentialHosts?: string[] } = {},
): SavedToolEnvelope {
  const credentialHosts = opts.credentialHosts ?? [];
  return {
    toolId,
    needsCredentials: credentialHosts.length > 0,
    artifact: {
      toolId,
      toolName: `generated_${toolId}`,
      description: "a saved tool",
      body: "return 1;",
      approvedHosts: ["api.example.com"],
      credentialHosts,
      manifest: {
        id: `toolgen.${toolId}`,
        version: "0.0.0",
        permissions: { network: [], filesystem: { read: [], write: [] } },
        updateChannel: "stable",
      },
      inputSchema: { type: "object", properties: {} },
    },
  };
}

/**
 * A `generated_tool` DB row -- the health-report half of `toolgen.list`'s saved listing.
 * `artifactJson` is a valid, parseable canonical artifact by default (so a test that leaves the
 * row HEALTHY still exercises `toSavedListEntry`'s fallback parse path meaningfully), but callers
 * asserting on a `disabledReason` never register the matching `SavedToolEnvelope`, mirroring a
 * tool that failed verification and was skipped by `loadSavedToolsIntoRegistry`.
 */
export function insertGeneratedToolRow(
  db: Database,
  toolId: string,
  over: Partial<Parameters<typeof insertSavedTool>[1]> = {},
): void {
  insertSavedTool(db, {
    toolId,
    toolName: `generated_${toolId}`,
    description: "a saved tool",
    artifactJson: JSON.stringify({
      toolId,
      toolName: `generated_${toolId}`,
      description: "a saved tool",
      body: "return 1;",
      approvedHosts: ["api.example.com"],
      credentialHosts: [],
      inputSchema: { type: "object", properties: {} },
      manifest: {
        id: `toolgen.${toolId}`,
        version: "0.0.0",
        updateChannel: "stable",
        network: [],
        filesystemWrite: [],
      },
    }),
    artifactDigest: "deadbeef",
    signature: "sig",
    pubkey: "pub",
    approvedAt: 1,
    savedAt: 1,
    lastLoadedAt: null,
    disabledReason: null,
    ...over,
  });
}

export interface TestCtx extends ToolgenCallCtx {
  broadcasts: Array<Record<string, unknown>>;
  /** Mirrors `broadcasts` above, but for the SEPARATE save broker -- see `saveConsent`'s docstring
   * on `ToolgenRpcCtx` for why the two must never be conflated. */
  saveBroadcasts: Array<Record<string, unknown>>;
  removeScriptCalls: string[];
  /** Backs the default `revokeCredentialsForTool` -- a REAL Vault, not a call-count stub, so the
   * "the credential is actually gone" tests exercise `deleteCredentialsForTool` for real rather
   * than trusting a mock that only records it was asked. */
  vault: NimbusVault;
  revokeCredentialsForToolCalls: string[];
  /** The temp dir `saveDeps.configDir` points at, so a test can assert `saved/<toolId>` is really
   * gone from disk after a revoke rather than trusting a call counter. */
  configDir: string;
  removeSavedDirCalls: string[];
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupToolgenRpcTests() {
  const brokers: ToolgenConsentBroker[] = [];

  const saveBrokers: ToolgenSaveConsentBroker[] = [];

  /** Every `makeCtx` database and temp `configDir`, released after the test that made them. */
  const ctxDbs: Database[] = [];

  const ctxConfigDirs: string[] = [];

  // Pending approvals hold live, ref'd TTL timers; clear them so none outlives its test. One left
  // pending does not stop `bun test` from exiting, but it keeps the event loop alive for every later
  // test in the process, which can hide the Windows hang testing/hold-event-loop.ts describes.
  afterEach(() => {
    for (const b of brokers.splice(0)) b.clear();
    for (const b of saveBrokers.splice(0)) b.clear();
    for (const db of ctxDbs.splice(0)) db.close();
    for (const dir of ctxConfigDirs.splice(0)) {
      try {
        // maxRetries: 0 -- fail fast on a pinned handle; a leaked temp dir is the accepted cost.
        rmSync(dir, { recursive: true, force: true, maxRetries: 0, retryDelay: 0 });
      } catch {
        /* best-effort */
      }
    }
  });

  function makeCtx(
    over: Partial<ToolgenGateDeps> = {},
    saveOver: Partial<ToolgenSaveDeps> = {},
  ): TestCtx {
    const db = new Database(":memory:");
    ctxDbs.push(db);
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const consent = new ToolgenConsentBroker();
    brokers.push(consent);
    const broadcasts: Array<Record<string, unknown>> = [];
    consent.setBroadcast((_m, params) => {
      broadcasts.push(params as Record<string, unknown>);
    });
    const saveConsent = new ToolgenSaveConsentBroker();
    saveBrokers.push(saveConsent);
    const saveBroadcasts: Array<Record<string, unknown>> = [];
    saveConsent.setBroadcast((_m, params) => {
      saveBroadcasts.push(params as Record<string, unknown>);
    });
    const registry = new ToolgenRegistry();
    const removeScriptCalls: string[] = [];
    const vault = new FakeVault();
    const revokeCredentialsForToolCalls: string[] = [];
    const removeSavedDirCalls: string[] = [];
    const configDir = mkdtempSync(join(tmpdir(), "nimbus-toolgen-rpc-"));
    ctxConfigDirs.push(configDir);
    return {
      callerKind: "cli",
      consent,
      saveConsent,
      broadcasts,
      saveBroadcasts,
      removeScriptCalls,
      vault,
      revokeCredentialsForToolCalls,
      configDir,
      removeSavedDirCalls,
      removeScript: async (toolId: string) => {
        removeScriptCalls.push(toolId);
      },
      // The REAL `removeSavedTool`, against the REAL temp `configDir` -- not a call-count stub. A
      // stub here would let "revoke drops the saved directory" pass while the directory survived,
      // which is exactly the class of defect this wiring exists to close.
      removeSavedDir: async (toolId: string) => {
        removeSavedDirCalls.push(toolId);
        await removeSavedTool(configDir, toolId);
      },
      revokeCredentialsForTool: async (toolId: string) => {
        revokeCredentialsForToolCalls.push(toolId);
        await deleteCredentialsForTool(vault, toolId);
      },
      gateDeps: {
        db,
        config: { ...DEFAULT_NIMBUS_TOOL_GENERATION_TOML, enabled: true },
        enforced: { capabilitiesDisabled: new Set<string>() },
        registry,
        draftTool: async () => ({
          body: "return 1;",
          inputSchema: { type: "object", properties: {} },
          grounding: { kind: "description_only" },
          attempts: 1,
          locality: "local",
        }),
        assertConfinement: async () => {},
        scriptDir: () => "/tmp/tg",
        writeScript: async () => "/tmp/tg/index.ts",
        spawn: async () => ({
          describe: async () => ({
            name: "t",
            description: "d",
            inputSchema: { type: "object", properties: {} },
          }),
          call: async () => null,
          close: async () => {},
        }),
        // Route through the broker so the RPC pair is exercised end to end, not stubbed out.
        requestApproval: (input, ttlMs) => consent.request(input, ttlMs),
        bindCredentials: async () => [],
        revokeCredentials: async () => {},
        now: () => 1_700_000_000_000,
        newId: () => "tg_a",
        ...over,
      },
      saveDeps: {
        db,
        configDir,
        config: { enabled: true },
        enforced: { capabilitiesDisabled: new Set<string>() },
        registry,
        vault,
        // Route through the SAVE broker, never `consent` -- this is the property fix round 1's
        // review item exists to protect: if this line ever reads `consent.request` instead, every
        // test in this file still passes (each injects its own stub), which is exactly why a
        // dedicated test below asserts the WIRE METHOD NAME a save prompt actually broadcasts under.
        requestApproval: (input, ttlMs) => saveConsent.request(input, ttlMs),
        now: () => 1_700_000_000_000,
        ...saveOver,
      },
      // Task 4's `toolgen.invoke` deps -- shares the SAME `registry` instance as `gateDeps`/
      // `saveDeps` above, matching production (`platform/assemble/toolgen-boot.ts` shares ONE
      // `toolgenRegistry` across all three). `spawn` throws by default so a test that reaches it without meaning to
      // fails loudly rather than silently returning a fake handle.
      invokeDeps: {
        config: { enabled: true },
        enforced: { capabilitiesDisabled: new Set<string>() },
        registry,
        spawn: async () => {
          throw new Error("spawn must not be reached unless a test wires a saved tool");
        },
        audit: () => {},
        disabledReasonFor: (toolId: string) => getSavedTool(db, toolId)?.disabledReason ?? null,
        confinementUnavailable: () => null,
        now: () => 1_700_000_000_000,
      },
    };
  }

  return { makeCtx };
}

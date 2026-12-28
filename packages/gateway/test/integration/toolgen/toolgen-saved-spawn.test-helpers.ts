import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_NIMBUS_TOOL_GENERATION_TOML } from "../../../src/config/nimbus-toml.ts";
import { CURRENT_SCHEMA_VERSION } from "../../../src/index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../../src/index/migrations/runner.ts";
import type { SandboxRunner } from "../../../src/platform/sandbox/sandbox-runner.ts";
import { createSandboxRunner } from "../../../src/platform/sandbox/sandbox-runner.ts";
import { ToolgenBroker } from "../../../src/toolgen/toolgen-broker.ts";
import {
  buildToolSpawnSpec,
  type GeneratedToolHandle,
  ioFromSpawnedChild,
  wireExitCallback,
  wireToolProtocol,
} from "../../../src/toolgen/toolgen-client.ts";
import { assertToolConfinement } from "../../../src/toolgen/toolgen-confinement.ts";
import type { DraftGeneration } from "../../../src/toolgen/toolgen-draft.ts";
import { createDraftToolClosure } from "../../../src/toolgen/toolgen-draft.ts";
import type { ToolgenGateDeps } from "../../../src/toolgen/toolgen-gate.ts";
import { createGeneratedTool } from "../../../src/toolgen/toolgen-gate.ts";
import { ToolgenRegistry } from "../../../src/toolgen/toolgen-registry.ts";
import type { ToolgenSaveDeps } from "../../../src/toolgen/toolgen-save-gate.ts";
import { saveGeneratedTool } from "../../../src/toolgen/toolgen-save-gate.ts";
import type { SavedSpawnDeps } from "../../../src/toolgen/toolgen-saved-spawn.ts";
import {
  readVerifiedSavedTool,
  rewriteSavedToolScript,
  savedToolDir,
} from "../../../src/toolgen/toolgen-saved-store.ts";
import { toolScriptDir, writeToolScript } from "../../../src/toolgen/toolgen-script-store.ts";
import type {
  CreateGeneratedToolRequest,
  ToolgenEnvelope,
} from "../../../src/toolgen/toolgen-types.ts";
import type { NimbusVault } from "../../../src/vault/nimbus-vault.ts";

// The Windows sandbox-helper override (why: `toolgen-saved-spawn.test.ts`). It sits here, not in a
// test file, so every file of this suite gets it before the first `createSandboxRunner()` call.
const WIN_HELPER =
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] ??
  resolve(import.meta.dir, "../../../src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe");
if (process.platform === "win32" && process.env["NIMBUS_SANDBOX_HELPER_PATH"] === undefined) {
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] = WIN_HELPER;
}

/**
 * The capability ENABLED, as both boot passes now require. `[tool_generation] enabled` and the
 * org-policy lock-off reach the DURABLE half (`toolgen-capability.ts`), so a real gateway boot
 * supplies these and a test that models one must too — they are REQUIRED rather than defaulted
 * precisely so a caller cannot get an enabled pass by forgetting them.
 */
export const CAPABILITY_ON = {
  config: { enabled: true },
  enforced: { capabilitiesDisabled: new Set<string>() },
} as const;

export const STUB_HOST = "api.example.com";
export const STUB_PAYLOAD = { ok: true, value: 7 };

/** A `nimbusFetch` call to the one approved host -- what a real drafting model is supposed to
 * produce: a JSON envelope naming a body that calls the helper, never a raw `fetch()`. */
export const fakeGenerate = async (_prompt: string): Promise<DraftGeneration | null> => ({
  text: JSON.stringify({
    inputSchema: { type: "object", properties: {} },
    body: `const res = await nimbusFetch("https://${STUB_HOST}/", { method: "GET" }); return JSON.parse(res.body);`,
  }),
  isLocal: true,
});

/**
 * A minimal `NimbusVault` backed by a SHARED `Map`, standing in for the OS keychain: two calls to
 * this function with the SAME `store` produce two distinct `NimbusVault` objects that nonetheless
 * see each other's writes -- exactly the property a real Vault has across two gateway processes on
 * one machine, and exactly what lets "gateway A" sign with a keypair "gateway B" can later verify
 * with, without either object being shared.
 */
export function makeSharedVault(store: Map<string, string>): NimbusVault {
  return {
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => {
      store.set(k, v);
    },
    delete: async (k: string) => {
      store.delete(k);
    },
    listKeys: async (prefix?: string) => {
      const keys = [...store.keys()];
      return prefix === undefined ? keys : keys.filter((k) => k.startsWith(prefix));
    },
  };
}

export function fakeLogger(): { warn: (...a: unknown[]) => void; info: (...a: unknown[]) => void } {
  return { warn: () => {}, info: () => {} };
}

/**
 * Reimplements `spawnGeneratedTool`'s body rather than calling it directly, for the reason
 * `toolgen-draft-e2e.test.ts` and `toolgen-network-denied.test.ts` both do the same:
 * `extensionProcessEnv` deliberately does not forward `NIMBUS_SANDBOX_HELPER_PATH` (I1's
 * baseline-key scoping), so the spawned `__nimbus-sandbox` wrapper would miss this repo's
 * `src-native` build under `bun test`. Every function called here is the exact production
 * primitive `spawnGeneratedTool` itself calls.
 */
async function spawnConfined(
  envelope: ToolgenEnvelope,
  broker: ToolgenBroker,
  cwd: string,
  onExit: () => void,
): Promise<GeneratedToolHandle> {
  const spec = buildToolSpawnSpec(envelope, cwd);
  const env = { ...spec.env };
  if (process.env["NIMBUS_SANDBOX_HELPER_PATH"] !== undefined) {
    env["NIMBUS_SANDBOX_HELPER_PATH"] = process.env["NIMBUS_SANDBOX_HELPER_PATH"];
  }
  const child = Bun.spawn<"pipe", "pipe", "inherit">([spec.command, ...spec.args], {
    env,
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const io = ioFromSpawnedChild(child);
  wireExitCallback(io, onExit);
  return wireToolProtocol(io, envelope, broker);
}

/** One independently-constructed gateway process's toolgen-relevant state -- never reused across
 * "boots" in this file. */
export interface GatewayHandle {
  readonly db: Database;
  readonly vault: NimbusVault;
  readonly registry: ToolgenRegistry;
  readonly broker: ToolgenBroker;
  readonly sandboxRunner: SandboxRunner;
}

export function buildCreateGateDeps(
  gw: GatewayHandle,
  configDir: string,
  draftTool: ToolgenGateDeps["draftTool"],
  onSpawned: (handle: GeneratedToolHandle) => void,
): ToolgenGateDeps {
  return {
    db: gw.db,
    config: { ...DEFAULT_NIMBUS_TOOL_GENERATION_TOML, enabled: true },
    enforced: { capabilitiesDisabled: new Set<string>() },
    registry: gw.registry,
    draftTool,
    assertConfinement: (manifest) =>
      assertToolConfinement({ runner: gw.sandboxRunner, manifest, cwd: configDir }),
    scriptDir: (toolId) => toolScriptDir(configDir, toolId),
    writeScript: (toolId, source) => writeToolScript(configDir, toolId, source),
    spawn: async (envelope) => {
      const handle = await spawnConfined(envelope, gw.broker, dirname(envelope.scriptPath), () =>
        gw.registry.markTerminated(envelope.artifact.toolId),
      );
      onSpawned(handle);
      return handle;
    },
    requestApproval: async () => true,
    bindCredentials: async () => [],
    revokeCredentials: async () => {},
    now: () => Date.now(),
    newId: () => randomUUID(),
  };
}

export function buildSaveDeps(gw: GatewayHandle, configDir: string): ToolgenSaveDeps {
  return {
    db: gw.db,
    configDir,
    config: { enabled: true },
    enforced: { capabilitiesDisabled: new Set<string>() },
    registry: gw.registry,
    vault: gw.vault,
    requestApproval: async () => true,
    now: () => Date.now(),
  };
}

export function buildSavedSpawnDeps(
  gw: GatewayHandle,
  configDir: string,
  pubkeyB64: string,
  row: { approvedAt: number },
  requiredReadPaths: () => readonly string[],
  onSpawned: (handle: GeneratedToolHandle) => void,
): SavedSpawnDeps {
  return {
    configDir,
    pubkeyB64,
    // A CALLER session distinct from gateway A's -- proves the saved tool is not smuggling gateway
    // A's session id along with it (see `SavedSpawnDeps.sessionId`'s own docstring).
    sessionId: "session-b-caller",
    row,
    runtime: { requiredReadPaths },
    readVerifiedSavedTool,
    savedToolDir,
    rewriteSavedToolScript,
    spawn: async (envelope) => {
      const handle = await spawnConfined(envelope, gw.broker, dirname(envelope.scriptPath), () => {
        // Saved-tool spawns are never registered into the registry's ephemeral collection in this
        // suite (matching today's only production caller shape -- there is none yet), so this is a
        // harmless no-op rather than a real termination flag.
        gw.registry.markTerminated(envelope.artifact.toolId);
      });
      onSpawned(handle);
      return handle;
    },
  };
}

export interface SavedFixture {
  readonly configDir: string;
  readonly dbPath: string;
  readonly vaultStore: Map<string, string>;
  readonly toolId: string;
}

/** One test file's own state. Call it once, at the top of the file. */
export function setupToolgenSavedSpawnTests() {
  let server: ReturnType<typeof Bun.serve> | undefined;

  let hits = 0;

  let dialed = "";

  function ensureServer(): ReturnType<typeof Bun.serve> {
    if (server === undefined) {
      server = Bun.serve({
        port: 0,
        fetch: () => {
          hits += 1;
          return new Response(JSON.stringify(STUB_PAYLOAD), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });
    }
    return server;
  }

  /**
   * Wired like `platform/assemble/toolgen-boot.ts` wires the real broker (`findArtifact`, covering BOTH the
   * ephemeral and the saved collection -- see `toolgen-registry.ts`'s docstring on why `get()` alone
   * is not enough for a request from a spawned SAVED tool), except for the network hop itself, which
   * redirects to the local stub server instead of the real internet.
   */
  function buildBroker(db: Database, registry: ToolgenRegistry): ToolgenBroker {
    const srv = ensureServer();
    return new ToolgenBroker({
      db,
      now: () => Date.now(),
      maxRequestsPerTool: DEFAULT_NIMBUS_TOOL_GENERATION_TOML.maxRequestsPerTool,
      requestTimeoutMs: DEFAULT_NIMBUS_TOOL_GENERATION_TOML.requestTimeoutMs,
      resolveHost: async (host) => (host === STUB_HOST ? ["93.184.216.34"] : []),
      readCredential: async () => null,
      approvedHostsFor: (toolId) => registry.findArtifact(toolId)?.approvedHosts ?? [],
      credentialHostsFor: (toolId) => registry.findArtifact(toolId)?.credentialHosts ?? [],
      doFetch: async (url, init) => {
        dialed = url;
        return fetch(`http://127.0.0.1:${srv.port}/`, init);
      },
    });
  }

  async function bootGateway(
    dbPath: string,
    vaultStore: Map<string, string>,
  ): Promise<GatewayHandle> {
    const db = new Database(dbPath);
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const vault = makeSharedVault(vaultStore);
    const registry = new ToolgenRegistry();
    const broker = buildBroker(db, registry);
    const sandboxRunner = await createSandboxRunner();
    return { db, vault, registry, broker, sandboxRunner };
  }

  /**
   * A COMPLETE gateway-A lifecycle: boot, create (drafts, approves and spawns a real ephemeral tool
   * that calls the stub host), save (a SECOND, standing owner approval that persists it), then a full
   * shutdown -- the ephemeral child closed, the registry drained, the database connection closed.
   * Every "gateway B" built afterward in this file constructs its OWN `Database`/`ToolgenRegistry`/
   * `ToolgenBroker`/`SandboxRunner` against the returned `dbPath`/`configDir`/`vaultStore` -- nothing
   * from gateway A survives this function returning except what a real restart would also leave
   * behind: the files on disk, the database row, and the Vault-equivalent backing store.
   */
  async function createAndSaveInGatewayA(dirTag: string): Promise<SavedFixture> {
    const configDir = mkdtempSync(join(tmpdir(), `nimbus-toolgen-saved-e2e-${dirTag}-`));
    const dbPath = join(configDir, "nimbus.db");
    const vaultStore = new Map<string, string>();
    const gw = await bootGateway(dbPath, vaultStore);
    let handle: GeneratedToolHandle | undefined;
    try {
      const draftTool = createDraftToolClosure({
        generate: fakeGenerate,
        hasDraftRoute: async () => true,
        findEndpoints: async () => [],
      });
      const req: CreateGeneratedToolRequest = {
        sessionId: "session-a",
        description: "fetch a JSON payload from the example API",
        hosts: [STUB_HOST],
      };
      const createOutcome = await createGeneratedTool(
        req,
        buildCreateGateDeps(gw, configDir, draftTool, (h) => {
          handle = h;
        }),
      );
      if (createOutcome.status !== "registered") {
        throw new Error(`expected "registered", got ${JSON.stringify(createOutcome)}`);
      }
      const { toolId } = createOutcome;

      const saveOutcome = await saveGeneratedTool({ toolId }, buildSaveDeps(gw, configDir));
      if (saveOutcome.status !== "saved") {
        throw new Error(`expected "saved", got ${JSON.stringify(saveOutcome)}`);
      }

      return { configDir, dbPath, vaultStore, toolId };
    } finally {
      // Full shutdown of gateway A. A later "gateway B" in this file must be provably independent of
      // whatever is left un-closed here.
      await handle?.close();
      await gw.registry.revokeAll();
      gw.db.close();
    }
  }

  return {
    get hits() {
      return hits;
    },
    set hits(value: typeof hits) {
      hits = value;
    },
    get dialed() {
      return dialed;
    },
    set dialed(value: typeof dialed) {
      dialed = value;
    },
    bootGateway,
    createAndSaveInGatewayA,
  };
}

import { Database } from "bun:sqlite";
import { afterAll } from "bun:test";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { DEFAULT_NIMBUS_TOOL_GENERATION_TOML } from "../../../src/config/nimbus-toml.ts";
import { appendAuditEntry } from "../../../src/db/audit-chain.ts";
import { resolveRuntimeById } from "../../../src/exec/exec-runtimes.ts";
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
import type { ToolgenGateDeps } from "../../../src/toolgen/toolgen-gate.ts";
import type { ToolgenInvokeDeps } from "../../../src/toolgen/toolgen-invoke-gate.ts";
import { TOOLGEN_SIGNING_PUBKEY } from "../../../src/toolgen/toolgen-keypair.ts";
import { ToolgenRegistry } from "../../../src/toolgen/toolgen-registry.ts";
import type { ToolgenSaveDeps } from "../../../src/toolgen/toolgen-save-gate.ts";
import { getSavedTool } from "../../../src/toolgen/toolgen-saved-repo.ts";
import { type SavedSpawnDeps, spawnSavedTool } from "../../../src/toolgen/toolgen-saved-spawn.ts";
import {
  readVerifiedSavedTool,
  rewriteSavedToolScript,
  savedToolDir,
} from "../../../src/toolgen/toolgen-saved-store.ts";
import { toolScriptDir, writeToolScript } from "../../../src/toolgen/toolgen-script-store.ts";
import {
  CLI_TOOLGEN_SESSION_ID,
  type ToolgenEnvelope,
} from "../../../src/toolgen/toolgen-types.ts";
import type { NimbusVault } from "../../../src/vault/nimbus-vault.ts";

// Same override, same reason as `toolgen-saved-spawn.test.ts`: the sandbox runner probes at
// construction, under `bun test`, before this repo's own `src-native` build is on PATH.
// It sits here, not in a test file, so every file of this suite gets it before the first runner.
const WIN_HELPER =
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] ??
  resolve(import.meta.dir, "../../../src-native/sandbox-helper-win32/nimbus-sandbox-helper.exe");
if (process.platform === "win32" && process.env["NIMBUS_SANDBOX_HELPER_PATH"] === undefined) {
  process.env["NIMBUS_SANDBOX_HELPER_PATH"] = WIN_HELPER;
}

export const CAPABILITY_ON = {
  config: { enabled: true },
  enforced: { capabilitiesDisabled: new Set<string>() },
} as const;

export const STUB_HOST = "api.example.com";
export const STUB_PAYLOAD = { ok: true, value: 7 };

export const fakeGenerate = async (_prompt: string): Promise<DraftGeneration | null> => ({
  text: JSON.stringify({
    inputSchema: { type: "object", properties: {} },
    body: `const res = await nimbusFetch("https://${STUB_HOST}/", { method: "GET" }); return JSON.parse(res.body);`,
  }),
  isLocal: true,
});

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

/** The production shape of `platform/assemble/toolgen-boot.ts`'s `toolgenInvokeDeps.spawn`, reproduced
 * against this harness's test doubles rather than the real Vault/broker. */
function buildInvokeSpawn(
  gw: GatewayHandle,
  configDir: string,
): (toolId: string) => Promise<GeneratedToolHandle> {
  return async (toolId) => {
    const pubkeyB64 = await gw.vault.get(TOOLGEN_SIGNING_PUBKEY);
    if (pubkeyB64 === null) {
      throw new Error("test setup: signing pubkey missing from vault");
    }
    const row = getSavedTool(gw.db, toolId);
    if (row === null) {
      throw new Error(`test setup: no generated_tool row for "${toolId}"`);
    }
    const savedSpawnDeps: SavedSpawnDeps = {
      configDir,
      pubkeyB64,
      sessionId: CLI_TOOLGEN_SESSION_ID,
      row: { approvedAt: row.approvedAt },
      runtime: { requiredReadPaths: () => resolveRuntimeById("bun").requiredReadPaths() },
      readVerifiedSavedTool,
      savedToolDir,
      rewriteSavedToolScript,
      spawn: (envelope) =>
        spawnConfined(envelope, gw.broker, dirname(envelope.scriptPath), () =>
          gw.registry.markTerminated(envelope.artifact.toolId),
        ),
    };
    return spawnSavedTool(toolId, savedSpawnDeps);
  };
}

export function buildInvokeDeps(gw: GatewayHandle, configDir: string): ToolgenInvokeDeps {
  return {
    ...CAPABILITY_ON,
    registry: gw.registry,
    spawn: buildInvokeSpawn(gw, configDir),
    audit: (entry) => appendAuditEntry(gw.db, entry),
    disabledReasonFor: (toolId) => getSavedTool(gw.db, toolId)?.disabledReason ?? null,
    confinementUnavailable: () => null,
    now: () => Date.now(),
  };
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupToolgenRunTests() {
  let server: ReturnType<typeof Bun.serve> | undefined;

  function ensureServer(): ReturnType<typeof Bun.serve> {
    if (server === undefined) {
      server = Bun.serve({
        port: 0,
        fetch: () =>
          new Response(JSON.stringify(STUB_PAYLOAD), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      });
    }
    return server;
  }

  afterAll(async () => {
    await server?.stop(true);
    server = undefined;
  });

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
      doFetch: async (_url, init) => fetch(`http://127.0.0.1:${srv.port}/`, init),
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

  return { bootGateway };
}

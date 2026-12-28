// The extension layer's part of the gateway's start: nothing may spawn before the installed files were checked
// (I16, I43), extension syncs go through the policy's filter (I22), a new block stops a running extension (I48), and
// a demo gateway asks the network for nothing (I41).
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { signTrustStatement } from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { insertExtensionRow, listExtensions } from "../../automation/extension-store.ts";
import { deriveExtensionServiceId } from "../../extensions/extension-service-id.ts";
import { upsertRunGrant } from "../../extensions/run-grant-store.ts";
import { recordTrustStatements } from "../../extensions/trust/trust-store.ts";
import { encodeBase64 } from "../../util/base64.ts";
import { processEnvGet, processEnvSet } from "../env-access.ts";
import { bootExtensions } from "./extension-boot.ts";
import { setupBootModuleTests, until } from "./testing/boot-modules.test-helpers.ts";

const fixture = setupBootModuleTests();

type BootArgs = Parameters<typeof bootExtensions>[0];

const AUTO_UPDATE_OFF = "NIMBUS_EXTENSIONS_DISABLE_AUTO_UPDATE";
let savedEnv: string | undefined;
let fetched: ReturnType<typeof spyOn>;

beforeEach(() => {
  savedEnv = processEnvGet(AUTO_UPDATE_OFF);
  processEnvSet(AUTO_UPDATE_OFF, undefined);
  // Nothing here may reach the network; a test that asks for a registry gets an empty answer.
  fetched = spyOn(globalThis, "fetch").mockImplementation(
    (async () => new Response("{}")) as unknown as typeof fetch,
  );
});
afterEach(() => {
  fetched.mockRestore();
  processEnvSet(AUTO_UPDATE_OFF, savedEnv);
});

const SEED = Uint8Array.from({ length: 32 }, (_, i) => i + 9);
const KEY = encodeBase64(nacl.sign.keyPair.fromSeed(SEED).publicKey);
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** An installed, enabled extension with files on disk and the owner's approval to run; `tampered` changes the entry. */
function install(id: string, opts: { tampered?: boolean; publisher?: string } = {}): void {
  const dir = join(fixture.paths.extensionsDir, id);
  const entry = "export {};\n";
  const manifest = JSON.stringify({
    id,
    version: "1.0.0",
    entry: "index.js",
    permissions: { network: [], filesystem: { read: [], write: [] } },
    sync: { contract: "1", intervalSeconds: 300, itemTypes: ["highlight"] },
    ...(opts.publisher === undefined
      ? {}
      : { publisher: { id: opts.publisher, key: KEY }, signature: `${"A".repeat(86)}==` }),
  });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "nimbus.extension.json"), manifest);
  writeFileSync(join(dir, "index.js"), opts.tampered === true ? `${entry}// changed\n` : entry);
  insertExtensionRow(fixture.db, {
    id,
    version: "1.0.0",
    install_path: dir,
    manifest_hash: sha256(manifest),
    entry_hash: sha256(entry),
    installed_at: 1,
    last_verified_at: 1,
    tree_digest: "d",
  });
  upsertRunGrant(fixture.db, {
    extension_id: id,
    service_id: deriveExtensionServiceId(id),
    version: "1.0.0",
    tree_digest: "d",
    permissions_json: JSON.stringify({ network: [], read: [], write: [] }),
    model_access: 0,
    approved_at: 1,
    credentials_json: "{}",
  });
}

const enabled = (): string[] =>
  listExtensions(fixture.db)
    .filter((r) => r.enabled === 1)
    .map((r) => r.id);

async function boot(over: Partial<BootArgs> = {}) {
  /** What the start did to the things it was handed, in order. */
  const did: string[] = [];
  const running = new Map<string, unknown>();
  const router = { airGap: true };
  const out = await bootExtensions({
    db: fixture.db,
    vault: fixture.vault,
    paths: fixture.paths,
    syncLogger: fixture.logger,
    notifications: fixture.notifications,
    sidecarStops: fixture.stops,
    sandboxRunner: fixture.sandboxRunner,
    llmRegistry: {
      llmRouter: { enforcesAirGap: () => router.airGap },
    } as unknown as BootArgs["llmRegistry"],
    connectorMesh: {
      stopExtensionClient: async (id: string) => void did.push(`stop ${id}`),
      userMcpProtectedRoots: () => [],
      callExtensionSyncTool: () => Promise.reject(new Error("no sync runs in this test")),
    } as unknown as BootArgs["connectorMesh"],
    syncScheduler: {
      unregister: (id: string) => {
        did.push(`unregister ${id}`);
        running.delete(id);
      },
      pause: (id: string) => void did.push(`pause ${id}`),
      resume: (id: string) => void did.push(`resume ${id}`),
      syncableFor: (id: string) => running.get(id),
    } as unknown as BootArgs["syncScheduler"],
    policyFilteredRegistrar: {
      register: (syncable) => {
        did.push(`register ${syncable.serviceId}`);
        running.set(syncable.serviceId, syncable);
      },
    },
    extensionRuntimeEnabled: true,
    extensionSpawnGate: { resolve: () => void did.push("gate open") },
    migration: { builtin: null, continuityTable: [] },
    trustComposition: { feed: null, snapshot: null },
    ...over,
  });
  return { out, did, router };
}

describe("before anything may spawn (I16, I43)", () => {
  test("the files are checked; an extension whose code changed is off and stopped before the gate opens", async () => {
    install("com.example.good");
    install("com.example.changed", { tampered: true });
    const { did } = await boot();
    const good = deriveExtensionServiceId("com.example.good");
    expect(did).toEqual(["stop com.example.changed", "gate open", `register ${good}`]);
    expect(enabled()).toEqual(["com.example.good"]);
  });

  test("the gate opens even when the check itself fails, so a start that fails never leaves a spawn waiting", async () => {
    let opened = 0;
    fixture.db.run("DROP TABLE extension");
    await expect(boot({ extensionSpawnGate: { resolve: () => void opened++ } })).rejects.toThrow(
      "no such table: extension",
    );
    expect(opened).toBe(1);
  });
});

describe("the extensions' own syncs (I22)", () => {
  const ID = "com.example.good";
  const SERVICE = deriveExtensionServiceId(ID);

  test("they register through the policy's filter, and the IPC methods reach the same registrations", async () => {
    install(ID);
    const { out, did } = await boot();
    expect(out.sync.syncServiceIdFor(ID)).toBe(SERVICE);
    out.sync.refresh(ID);
    out.sync.unregister(ID);
    expect(out.sync.syncServiceIdFor(ID)).toBeUndefined();
    expect(did).toEqual([
      "gate open",
      `register ${SERVICE}`,
      `unregister ${SERVICE}`,
      `register ${SERVICE}`,
      `unregister ${SERVICE}`,
    ]);
  });

  test("a connector the policy blocks is dropped by the filter and stays unregistered", async () => {
    install(ID);
    const { out } = await boot({ policyFilteredRegistrar: { register: () => {} } });
    expect(out.sync.syncServiceIdFor(ID)).toBeUndefined();
  });

  test("an update the owner has not approved pauses the sync", async () => {
    install(ID);
    const { out, did } = await boot();
    fixture.db.run("UPDATE extension SET tree_digest = 'other'");
    out.sync.refresh(ID);
    expect(did.slice(-2)).toEqual([`unregister ${SERVICE}`, `pause ${SERVICE}`]);
  });

  test("with the runtime off nothing registers", async () => {
    install(ID);
    const { did } = await boot({ extensionRuntimeEnabled: false });
    expect(did).toEqual(["gate open"]);
  });
});

test("a newly recorded takedown stops the extension and tells the owner (I48)", async () => {
  const { out, did } = await boot();
  install("com.example.good", { publisher: "acme" });
  const statement = await signTrustStatement(
    {
      kind: "extension.takedown",
      issuedAt: "2026-10-26T12:00:00Z",
      signerKey: KEY,
      extensionId: "com.example.good",
      publisherId: "acme",
      versions: "*",
      reason: "malware",
    },
    SEED,
  );
  const { insertedIds } = recordTrustStatements(
    fixture.db,
    [statement],
    { kind: "feed", nimbusRootKey: KEY },
    1,
  );
  expect(insertedIds).toHaveLength(1);
  out.ipcOptions().registryFetch?.onTrustRecorded?.(insertedIds);
  await until(() => fixture.toasts.length > 0);
  expect(did.at(-1)).toBe("stop com.example.good");
  expect(fixture.toasts[0]).toStartWith("Extension blocked: com.example.good: it was taken down");
});

describe("what the IPC server is handed", () => {
  test("one fetch for the registries, the updates and the trust feed, with the air gap of the moment", async () => {
    const { out, router } = await boot();
    const options = out.ipcOptions();
    expect(Object.keys(options).sort()).toEqual([
      "extensionsAutoUpdate",
      "extensionsAutoUpdateDiag",
      "migrationEngine",
      "registryFetch",
      "trustFeed",
    ]);
    expect(options.registryFetch?.enforceAirGap()).toBe(true);
    expect(options.extensionsAutoUpdateDiag?.airGapBlocked).toBe(true);
    router.airGap = false;
    expect(options.registryFetch?.enforceAirGap()).toBe(false);
    expect(out.ipcOptions().extensionsAutoUpdateDiag?.airGapBlocked).toBe(false);

    expect(fetched).not.toHaveBeenCalled();
    await options.registryFetch?.fetchFn("https://registry.example/index.json", {});
    expect(fetched).toHaveBeenCalledTimes(1);
  });

  test("a demo gateway gets no trust feed and no updates, and evaluates no connector move (I41)", async () => {
    // A move whose old connector is still part of the gateway: the evaluation says so in the log and fetches nothing.
    const migration = {
      builtin: { url: "https://registry.example/", rootKey: KEY },
      continuityTable: [
        {
          legacyServiceId: "github",
          extensionId: "com.example.github",
          publisherKey: KEY,
          sourceRootFingerprint: "f",
          credentials: { token: "github.pat" },
          expectedPermissions: { network: [], read: [], write: [] },
          itemTypes: ["issue"],
        },
      ],
    };
    const evaluated = (): boolean =>
      fixture.logLines.join("").includes("connector migration skipped");

    const { out } = await boot({ paths: fixture.demoPaths, migration });
    expect(Object.keys(out.ipcOptions()).sort()).toEqual(["migrationEngine", "registryFetch"]);
    expect(evaluated()).toBe(false);

    await boot({ migration });
    expect(evaluated()).toBe(true);
    expect(fetched).not.toHaveBeenCalled();
  });
});

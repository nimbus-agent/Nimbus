import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { publisherKeyFingerprint } from "@nimbus-dev/registry-format";
import { planNothing } from "../../test/helpers/empty-update-plan.ts";
import { listExtensions } from "../automation/extension-store.ts";
import { AutoUpdateCache } from "../extensions/auto-update-cache.ts";
import {
  _resetAutoUpdateMutexForTests,
  type AutoUpdateRpcDeps,
} from "../extensions/auto-update-rpc.ts";
import type { AvailableUpdate } from "../extensions/auto-update-types.ts";
import { EXTENSION_MANIFEST_FILENAME } from "../extensions/manifest.ts";
import { readPublisherKey, writePublisherKey } from "../extensions/publisher-keys.ts";
import {
  encodeBase64,
  generateEd25519Keypair,
  signManifest,
} from "../extensions/verify-signature.ts";
import { MockVault } from "../vault/mock.ts";
import { AutomationRpcError, dispatchAutomationRpc } from "./automation-rpc.ts";
import { setGatewayEventBroadcast } from "./gateway-events.ts";
import {
  rejectionOf,
  setupAutomationRpcEdgesTests,
} from "./testing/automation-rpc.edges.test-helpers.ts";

const { indexDb, tempDir } = setupAutomationRpcEdgesTests();

type StateChanged = {
  extensionId: string;
  action: string;
  ok: boolean;
  error?: string;
};

/** Captures every `extension.stateChanged` payload broadcast while the test runs. */
function captureStateChanges(): StateChanged[] {
  const seen: StateChanged[] = [];
  setGatewayEventBroadcast((method, params) => {
    const p = params as { kind?: string; payload?: StateChanged };
    if (method === "gateway.event" && p.kind === "extension.stateChanged" && p.payload) {
      seen.push(p.payload);
    }
  });
  return seen;
}

describe("extension.install through the RPC", () => {
  /** A Vault whose every read rejects with a bare (non-Error) value. */
  function rejectingVault(reason: string): MockVault {
    const vault = new MockVault();
    vault.get = () => Promise.reject(reason);
    return vault;
  }
  const BLANK_KEY_REFUSAL =
    'extension is signed by publisher "test-pub" and no key for it is cached in the Vault; re-run with `--publisher-key <path>` naming that publisher\'s public key file (for an extension you signed yourself, the `.pub` file `nimbus extension keygen` wrote beside your key)';

  function unsignedSource(root: string, id: string, version: string): string {
    const src = join(root, "src");
    mkdirSync(join(src, "dist"), { recursive: true });
    writeFileSync(
      join(src, EXTENSION_MANIFEST_FILENAME),
      JSON.stringify({ id, version, entry: "dist/index.js" }),
      "utf8",
    );
    writeFileSync(join(src, "dist", "index.js"), "export {}\n", "utf8");
    return src;
  }

  async function signedSource(root: string, keypair: { pubkey: Uint8Array; privkey: Uint8Array }) {
    const src = join(root, "signed-src");
    mkdirSync(join(src, "dist"), { recursive: true });
    const manifest = {
      id: "test.ext.signed",
      version: "1.0.0",
      permissions: {},
      publisher: { id: "test-pub", key: encodeBase64(keypair.pubkey) },
    };
    const signature = await signManifest(manifest, keypair.privkey);
    writeFileSync(
      join(src, EXTENSION_MANIFEST_FILENAME),
      JSON.stringify({ ...manifest, signature }),
    );
    writeFileSync(join(src, "dist", "index.js"), "export default {};");
    return src;
  }

  /** Stands in for the executor gate the server dispatcher builds; approves everything. */
  const approveAll = async (): Promise<boolean> => true;

  test("an unsigned extension installs, and the event names the INSTALLED id, not the source path", async () => {
    const root = tempDir("nimbus-auto-install-");
    const src = unsignedSource(root, "test.ext.rpc", "1.2.3");
    const extensionsDir = join(root, "extensions");
    const db = indexDb();
    const events = captureStateChanges();

    const out = await dispatchAutomationRpc({
      method: "extension.install",
      ownerGate: approveAll,
      params: { sourcePath: src },
      db,
      extensionsDir,
    });
    expect(out.kind).toBe("hit");
    const value = (out as { value: Record<string, unknown> }).value;
    expect(value["id"]).toBe("test.ext.rpc");
    expect(value["version"]).toBe("1.2.3");
    expect(value["installPath"]).toBe(join(extensionsDir, "test.ext.rpc"));
    expect(value["manifestHash"]).toMatch(/^[0-9a-f]{64}$/);
    expect(value["entryHash"]).toMatch(/^[0-9a-f]{64}$/);
    expect(listExtensions(db).map((r) => r.id)).toEqual(["test.ext.rpc"]);
    expect(events).toEqual([{ extensionId: "test.ext.rpc", action: "install", ok: true }]);
  });

  test("a signed extension verifies against an explicit key path, trimmed, and the key lands in the vault", async () => {
    const root = tempDir("nimbus-auto-signed-");
    const keypair = generateEd25519Keypair();
    const src = await signedSource(root, keypair);
    const keyFile = join(root, "publisher.key");
    writeFileSync(keyFile, `${encodeBase64(keypair.pubkey)}\n`);
    const vault = new MockVault();

    const out = await dispatchAutomationRpc({
      method: "extension.install",
      ownerGate: approveAll,
      // Padded on purpose: read untrimmed, the path names no file and the install fails.
      params: { sourcePath: src, publisherKeyPath: `  ${keyFile}  ` },
      db: indexDb(),
      extensionsDir: join(root, "extensions"),
      vault,
    });
    expect((out as { value: { id: string } }).value.id).toBe("test.ext.signed");
    const stored = await readPublisherKey(vault, "test-pub");
    expect(stored === undefined ? undefined : encodeBase64(stored)).toBe(
      encodeBase64(keypair.pubkey),
    );
  });

  test("a BLANK key path is not passed on: with no Vault key the install refuses naming --publisher-key", async () => {
    const root = tempDir("nimbus-auto-blankkey-");
    const src = await signedSource(root, generateEd25519Keypair());
    const events = captureStateChanges();
    const err = await rejectionOf(
      dispatchAutomationRpc({
        method: "extension.install",
        ownerGate: approveAll,
        params: { sourcePath: src, publisherKeyPath: "   " },
        db: indexDb(),
        extensionsDir: join(root, "extensions"),
        vault: new MockVault(),
      }),
    );
    expect(err).toBeInstanceOf(AutomationRpcError);
    expect((err as AutomationRpcError).rpcCode).toBe(-32602);
    expect((err as AutomationRpcError).message).toBe(BLANK_KEY_REFUSAL);
    expect(events).toEqual([
      {
        extensionId: src,
        action: "install",
        ok: false,
        error: BLANK_KEY_REFUSAL,
      },
    ]);
  });

  test("a Vault read that rejects with a NON-Error is still a -32602 carrying its text", async () => {
    // The rejection reaches the wire as a message either way, never as a bare value the JSON-RPC
    // layer cannot render.
    const root = tempDir("nimbus-auto-rejectfetch-");
    const src = await signedSource(root, generateEd25519Keypair());
    const events = captureStateChanges();
    const err = await rejectionOf(
      dispatchAutomationRpc({
        method: "extension.install",
        ownerGate: approveAll,
        params: { sourcePath: src },
        db: indexDb(),
        extensionsDir: join(root, "extensions"),
        vault: rejectingVault("vault socket closed"),
      }),
    );
    expect(err).toBeInstanceOf(AutomationRpcError);
    expect((err as AutomationRpcError).rpcCode).toBe(-32602);
    expect((err as AutomationRpcError).message).toBe("vault socket closed");
    expect(events.map((e) => e.error)).toEqual(["vault socket closed"]);
  });

  test("REFUSES without the owner gate, and writes nothing (Non-Negotiable 2)", async () => {
    const root = tempDir("nimbus-auto-nogate-");
    const src = unsignedSource(root, "test.ext.nogate", "1.0.0");
    const extensionsDir = join(root, "extensions");
    const db = indexDb();
    const err = await rejectionOf(
      dispatchAutomationRpc({
        method: "extension.install",
        params: { sourcePath: src },
        db,
        extensionsDir,
      }),
    );
    expect((err as AutomationRpcError).rpcCode).toBe(-32603);
    expect((err as AutomationRpcError).message).toContain("HITL gate");
    expect(listExtensions(db)).toEqual([]);
    expect(existsSync(join(extensionsDir, "test.ext.nogate"))).toBe(false);
  });

  test("a DENIED gate installs nothing: no row, no directory", async () => {
    const root = tempDir("nimbus-auto-deny-");
    const src = unsignedSource(root, "test.ext.denied", "1.0.0");
    const extensionsDir = join(root, "extensions");
    const db = indexDb();
    const err = await rejectionOf(
      dispatchAutomationRpc({
        method: "extension.install",
        ownerGate: async () => false,
        params: { sourcePath: src },
        db,
        extensionsDir,
      }),
    );
    expect((err as AutomationRpcError).message).toStartWith("ERR_EXTENSION_INSTALL_NOT_APPROVED");
    expect(listExtensions(db)).toEqual([]);
    expect(existsSync(join(extensionsDir, "test.ext.denied"))).toBe(false);
  });

  test("the gate is asked as extension.install, over the RESOLVED plan, before the copy", async () => {
    const root = tempDir("nimbus-auto-payload-");
    const keypair = generateEd25519Keypair();
    const src = await signedSource(root, keypair);
    const extensionsDir = join(root, "extensions");
    const seen: Array<{ type: string; payload: Record<string, unknown>; copied: boolean }> = [];
    // Answered No: this test is about what the owner was asked, and that the question came before
    // anything reached the disk.
    const vault = new MockVault();
    await writePublisherKey(vault, "test-pub", keypair.pubkey);
    await rejectionOf(
      dispatchAutomationRpc({
        method: "extension.install",
        ownerGate: async (action) => {
          seen.push({
            ...action,
            copied: existsSync(join(extensionsDir, "test.ext.signed")),
          });
          return false;
        },
        params: { sourcePath: src },
        db: indexDb(),
        extensionsDir,
        vault,
      }),
    );
    expect(seen).toHaveLength(1);
    const [asked] = seen;
    expect(asked?.type).toBe("extension.install");
    expect(asked?.copied).toBe(false);
    expect(asked?.payload).toEqual({
      id: "test.ext.signed",
      version: "1.0.0",
      sourcePath: realpathSync(src), // slice 5a: the real path (macOS temp sits under /var -> /private/var)
      // R6: no Nimbus verification is stored, so the prompt says so plainly.
      verifiedPublisher: null,
      publisherBadge: "Unverified publisher",
      publisher: {
        id: "test-pub",
        fingerprint: publisherKeyFingerprint(encodeBase64(keypair.pubkey)),
      },
      permissions: { network: [], filesystem: { read: [], write: [] } },
      installs: [{ id: "test.ext.signed", version: "1.0.0" }],
      // Set on every install the gateway has a Vault for; this manifest requires no connector.
      connectorRequirements: [],
      // No sandbox or path environment is wired here, and the prompt says so rather than staying silent.
      networkReach: "not known here (the sandbox is not available to ask)",
      fileAccess: "reads none · writes none (not checked here)",
      // A local install states the evidence it does not have.
      baseline: "not run (from a local folder)",
      tested: "not evaluated (from a local folder)",
      history: "none (from a local folder)",
      checked: "no checks published (from a local folder)",
    });
  });
});

describe("extension.update — the stateChanged event mirrors the outcome", () => {
  beforeEach(() => _resetAutoUpdateMutexForTests());

  function availableUpdate(id: string): AvailableUpdate {
    return {
      id,
      displayName: id,
      fromVersion: "1.0.0",
      toVersion: "1.1.0",
      channel: "stable",
      changelog: "",
      publisherStatus: "verified",
      manifestHash: "abcdef0123456789abcdef0123456789",
      signatureB64: "",
      entryHash: "",
      packageSha256: "f".repeat(64),
      packageSizeBytes: 100,
      sourceRegistry: "main",
      rootFingerprint: "c".repeat(32),
      packagePath: "extensions/x/1.1.0/package.tgz",
      permissionDiff: {
        network: { added: [], removed: [] },
        filesystem: { read: { added: [], removed: [] }, write: { added: [], removed: [] } },
      },
      verificationStatus: "verified",
      detectedAt: 0,
    };
  }

  function deps(overrides: Partial<AutoUpdateRpcDeps> = {}): {
    deps: AutoUpdateRpcDeps;
    upgraded: string[];
  } {
    const upgraded: string[] = [];
    const cache = new AutoUpdateCache();
    cache.upsert(availableUpdate("com.example.upd"));
    return {
      upgraded,
      deps: {
        cache,
        forcePoll: async () => {},
        gate: async () => "proceed",
        performUpgrade: async (c) => {
          upgraded.push(`${c.id}@${c.toVersion}`);
          return { orphanedDependencies: [] };
        },
        performDowngrade: async () => ({ orphanedDependencies: [] }),
        appendAudit: async () => {},
        getInstalledVersion: async () => "1.0.0",
        hasPrevVersion: async () => false,
        planUpdate: planNothing,
        ...overrides,
      },
    };
  }

  test("an applied update reports ok:true and carries no error", async () => {
    const events = captureStateChanges();
    const { deps: autoUpdate, upgraded } = deps();
    const out = await dispatchAutomationRpc({
      method: "extension.update",
      params: { id: "com.example.upd", toVersion: "1.1.0" },
      db: indexDb(),
      autoUpdate,
    });
    expect(out).toEqual({ kind: "hit", value: { applied: true, jobId: "abcdef0123456789" } });
    expect(upgraded).toEqual(["com.example.upd@1.1.0"]);
    expect(events).toEqual([{ extensionId: "com.example.upd", action: "update", ok: true }]);
  });

  test("with no id at all the event still fires, naming the empty id and the cache miss", async () => {
    const events = captureStateChanges();
    const out = await dispatchAutomationRpc({
      method: "extension.update",
      params: {},
      db: indexDb(),
      autoUpdate: deps().deps,
    });
    expect(out).toEqual({ kind: "hit", value: { applied: false, reason: "cache_miss" } });
    expect(events).toEqual([{ extensionId: "", action: "update", ok: false, error: "cache_miss" }]);
  });

  test("a THROWN failure is reported and rethrown — including one that is not an Error", async () => {
    const events = captureStateChanges();
    const err = await rejectionOf(
      dispatchAutomationRpc({
        method: "extension.update",
        params: { id: "com.example.upd", toVersion: "1.1.0" },
        db: indexDb(),
        autoUpdate: deps({ gate: () => Promise.reject("consent broker offline") }).deps,
      }),
    );
    expect(err).toBe("consent broker offline");
    expect(events).toEqual([
      {
        extensionId: "com.example.upd",
        action: "update",
        ok: false,
        error: "consent broker offline",
      },
    ]);
  });

  test("an unwired auto-update is a thrown -32603 the event reports by its message", async () => {
    const events = captureStateChanges();
    const err = await rejectionOf(
      dispatchAutomationRpc({
        method: "extension.update",
        params: { id: "com.example.upd" },
        db: indexDb(),
      }),
    );
    expect((err as AutomationRpcError).rpcCode).toBe(-32603);
    expect(events).toEqual([
      {
        extensionId: "com.example.upd",
        action: "update",
        ok: false,
        error: "Gateway is not configured with auto-update support",
      },
    ]);
  });

  test("checkForUpdates with no params object lists the cache", async () => {
    const out = await dispatchAutomationRpc({
      method: "extension.checkForUpdates",
      params: null,
      db: indexDb(),
      autoUpdate: deps().deps,
    });
    expect(out.kind).toBe("hit");
    expect((out as { value: AvailableUpdate[] }).value.map((u) => u.id)).toEqual([
      "com.example.upd",
    ]);
  });
});

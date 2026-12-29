import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bytesToHex } from "@noble/hashes/utils.js";
import { makeInMemoryVault } from "../../../../test/helpers/in-memory-vault.ts";
import { rmDirWithRetry } from "../../../../test/helpers/rm-dir-with-retry.ts";
import type { QuorumRule } from "../../../config/nimbus-toml.ts";
import { delegatedApprovalBroker } from "../../../engine/delegated-approval-broker.ts";
import type { ExecutorDelegationDep } from "../../../engine/executor.ts";
import { quorumCoordinator } from "../../../engine/quorum/quorum-singleton.ts";
import { federationConsent } from "../../../federation/consent-broker.ts";
import { loadOrCreateFederationIdentity } from "../../../federation/federation-identity.ts";
import { buildFederationRuntime } from "../../../federation/federation-runtime.ts";
import { preflightConsent } from "../../../federation/preflight-consent-broker.ts";
import type { buildIdentityBoot } from "../../../identity/identity-boot.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../../index/migrations/runner.ts";
import type { createIpcServer } from "../../../ipc/index.ts";
import { sendFederatedOverWire } from "../../../ipc/lan-client.ts";
import { type BoxKeypair, generateBoxKeypair } from "../../../ipc/lan-crypto.ts";
import { generatePairingCode } from "../../../ipc/lan-pairing.ts";
import type { PolicyGate } from "../../../policy/policy-gate.ts";
import type { NimbusVault } from "../../../vault/nimbus-vault.ts";
import { processEnvGet, processEnvSet } from "../../env-access.ts";
import { createLinuxPaths } from "../../paths.ts";
import { bootFederationIntoIpcOpts } from "../federation-boot.ts";

export type IdentityRef = ReturnType<typeof buildIdentityBoot>;

export const peerIdFor = (pub: Uint8Array): string => `peer:${bytesToHex(pub.subarray(0, 8))}`;

const policyGateWith = (quorum: Map<string, QuorumRule>): PolicyGate =>
  ({
    enforced: () => ({
      retentionDays: 30,
      retentionMinDays: 0,
      hitlRequired: new Set<string>(),
      quorum,
      capabilitiesDisabled: new Set<string>(),
      chatops: { channels: new Map(), ownership: new Map() },
    }),
  }) as unknown as PolicyGate;

/**
 * Gateway B, booted through `bootFederationIntoIpcOpts` with its LAN listener on loopback, and a
 * second gateway A (a box keypair and its own index) that pairs with it and calls it over the wire.
 */
export interface FederationWire {
  /** B's config folder, database, vault, index, IPC options and registered stops. */
  readonly root: string;
  readonly db: Database;
  readonly vault: NimbusVault;
  readonly localIndex: LocalIndex;
  readonly ipcOpts: Parameters<typeof createIpcServer>[0];
  readonly stops: Array<() => void>;
  readonly holder: { current: IdentityRef | undefined };
  /** B's rules for tools that several people must approve; empty at first. */
  readonly quorum: Map<string, QuorumRule>;
  /** The connectors B's org policy blocks; none at first. */
  readonly blocked: Set<string>;
  /** B's own consent timeout is 5 seconds. */
  bootB(identityEnabled?: boolean): Promise<ExecutorDelegationDep | undefined>;
  /** A pairs with B (the production outbound handshake); returns the id under which B knows A. */
  pairA(): Promise<string>;
  /** A calls B and hangs up when no answer came within `answerTimeoutMs`. */
  call(method: string, params: Record<string, unknown>, answerTimeoutMs?: number): Promise<unknown>;
  /** B's audit rows whose action type starts with `prefix`, oldest first. */
  auditTypes(prefix: string): string[];
  close(): Promise<void>;
}

export async function openFederationWire(): Promise<FederationWire> {
  const root = mkdtempSync(join(tmpdir(), "assemble-fedwire-"));
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
  const vault = makeInMemoryVault();
  const localIndex = new LocalIndex(db);
  const ipcOpts = {} as unknown as FederationWire["ipcOpts"];
  const stops: Array<() => void> = [];
  const holder: FederationWire["holder"] = { current: undefined };
  const quorum: FederationWire["quorum"] = new Map();
  const blocked = new Set<string>();
  const aKp: BoxKeypair = generateBoxKeypair();
  const bPub = (await loadOrCreateFederationIdentity(vault)).publicKey;
  const portOfB = (): number => ipcOpts.lanServer?.listenAddr()?.port ?? 0;
  const savedPort = processEnvGet("NIMBUS_LAN_PORT");
  processEnvSet("NIMBUS_LAN_PORT", "0");
  writeFileSync(join(root, "nimbus.toml"), ["[lan]", 'bind = "127.0.0.1"'].join("\n"));

  return {
    root,
    db,
    vault,
    localIndex,
    ipcOpts,
    stops,
    holder,
    quorum,
    blocked,
    bootB: (identityEnabled = false) =>
      bootFederationIntoIpcOpts({
        federationCfg: {
          enabled: true,
          consentTimeoutSeconds: 5,
          mdnsEnabled: false,
          mdnsBind: "127.0.0.1",
        },
        paths: { ...createLinuxPaths(), configDir: root, sandboxDir: join(root, "sandbox") },
        vault,
        db,
        localIndex,
        ipcOpts,
        sidecarStops: stops,
        policyGate: policyGateWith(quorum),
        isConnectorAllowed: (service) => !blocked.has(service),
        identityEnabled,
        identityBootRefHolder: holder,
        log: { debug: () => {}, warn: () => {} },
      }),
    pairA: async () => {
      const aDb = new Database(":memory:");
      runIndexedSchemaMigrations(aDb, CURRENT_SCHEMA_VERSION);
      const runtime = buildFederationRuntime(
        { enabled: true, consentTimeoutSeconds: 30, mdnsEnabled: false, mdnsBind: "127.0.0.1" },
        new LocalIndex(aDb),
        aKp,
      );
      if (runtime === undefined) throw new Error("federation runtime should be enabled");
      const code = generatePairingCode();
      ipcOpts.lanPairingWindow?.open(code);
      await runtime.pairing.initiatePair("127.0.0.1", portOfB(), code);
      return peerIdFor(aKp.publicKey);
    },
    call: (method, params, answerTimeoutMs = 5000) =>
      sendFederatedOverWire({
        host: "127.0.0.1",
        port: portOfB(),
        selfKp: aKp,
        peerPubkey: bPub,
        method,
        params,
        answerTimeoutMs,
        link: { known: 1 },
      }),
    auditTypes: (prefix) =>
      (
        db
          .query("SELECT action_type FROM audit_log WHERE action_type LIKE ? ORDER BY id")
          .all(`${prefix}%`) as Array<{ action_type: string }>
      ).map((r) => r.action_type),
    close: async () => {
      for (const s of stops.splice(0).reverse()) s();
      federationConsent.setBroadcast(() => {});
      preflightConsent.setBroadcast(() => {});
      delegatedApprovalBroker.setBroadcast(() => {});
      quorumCoordinator.setBroadcast(() => {});
      await new Promise((r) => setTimeout(r, 20));
      processEnvSet("NIMBUS_LAN_PORT", savedPort);
      db.close();
      rmDirWithRetry(root);
    },
  };
}

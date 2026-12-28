import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  publisherKeyFingerprint,
  type RegistryIndex,
  registryIndexSigningBytes,
} from "@nimbus-dev/registry-format";
import nacl from "tweetnacl";
import { insertRegistry } from "../../extensions/registry/registry-store.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { encodeBase64 } from "../../util/base64.ts";
import type { RegistryFetchBag, RegistryOwnerGate } from "../registry-rpc.ts";
import { dispatchRegistryRpc } from "../registry-rpc.ts";

const KEYPAIR = nacl.sign.keyPair.fromSeed(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
export const ROOT_KEY = encodeBase64(KEYPAIR.publicKey);
export const FINGERPRINT = publisherKeyFingerprint(ROOT_KEY);
const NOW = Date.parse("2026-10-18T12:00:00Z");

export function signedIndex(sequence: number, generatedAt = "2026-10-18T12:00:00Z"): RegistryIndex {
  const base = {
    format: 1 as const,
    rootKey: ROOT_KEY,
    sequence,
    generatedAt,
    extensions: {},
  };
  const sig = nacl.sign.detached(registryIndexSigningBytes(base), KEYPAIR.secretKey);
  return { ...base, signature: encodeBase64(sig) };
}

export const fetchBag = (over: Partial<RegistryFetchBag> = {}): RegistryFetchBag => ({
  fetchFn: () => Promise.reject(new Error("unexpected network")),
  enforceAirGap: () => false,
  now: () => NOW,
  production: false,
  // Neutral test default: never reach the real official registry host.
  builtin: null,
  ...over,
});

export function gateRecorder(answer: boolean): { gate: RegistryOwnerGate; asked: unknown[] } {
  const asked: unknown[] = [];
  return {
    asked,
    gate: async (a) => {
      asked.push(a);
      return answer;
    },
  };
}

export type FixtureVersion = {
  version: string;
  channel: "stable" | "beta";
  name: string;
  manifestOverride?: string;
  /** The manifest's `repository` (provenance). */
  repository?: string;
  /** The manifest's declared `filesystem` permissions. */
  filesystem?: { read: string[]; write: string[] };
  /** The version entry's `provenance`, as a registry's sign job records it. */
  provenance?: unknown;
  /** The version entry's raw `quality`, as a registry's sign job records it. */
  quality?: unknown;
  /** The manifest's declared `network` hosts; defaults to one host. */
  network?: string[];
  /** The manifest's `kind`. */
  kind?: "starter-pack";
  /** The manifest's optional `funding` and `license`, written as given. */
  funding?: unknown;
  license?: unknown;
};

/** A local registry directory with a root-signed index and one manifest per version. */
export function makeRegistry(
  dir: string,
  extensions: Record<string, { publisherId: string; versions: FixtureVersion[] }>,
  sequence = 3,
  extra: Record<string, unknown> = {},
): void {
  const entries: RegistryIndex["extensions"] = {};
  const built: Record<string, unknown> = {};
  for (const [id, ext] of Object.entries(extensions)) {
    const versions: Record<string, unknown> = {};
    for (const v of ext.versions) {
      const base = `extensions/${id}/${v.version}`;
      const manifest = JSON.stringify({
        id,
        name: v.name,
        version: v.version,
        ...(v.kind === undefined && { entry: "dist/index.js" }),
        // A starter pack declares neither an entry nor permissions, and must depend on something.
        ...(v.kind === undefined && {
          permissions: {
            network: v.network ?? ["api.example.com"],
            ...(v.filesystem !== undefined && { filesystem: v.filesystem }),
          },
        }),
        ...(v.repository !== undefined && { repository: v.repository }),
        ...(v.funding !== undefined && { funding: v.funding }),
        ...(v.license !== undefined && { license: v.license }),
        ...(v.kind !== undefined && { kind: v.kind, dependsOn: { "other.ext": "^1.0.0" } }),
      });
      mkdirSync(join(dir, base), { recursive: true });
      writeFileSync(join(dir, base, "manifest.json"), v.manifestOverride ?? manifest);
      versions[v.version] = {
        channel: v.channel,
        name: v.name,
        manifest: `${base}/manifest.json`,
        manifestSha256: createHash("sha256").update(manifest).digest("hex"),
        package: `${base}/package.tgz`,
        packageSha256: "a".repeat(64),
        packageSizeBytes: 1234,
        entryHash: "b".repeat(64),
        publishedAt: "2026-10-01T00:00:00Z",
        ...(v.provenance !== undefined && { provenance: v.provenance }),
        ...(v.quality !== undefined && { quality: v.quality }),
      };
    }
    built[id] = { publisher: { id: ext.publisherId, key: ROOT_KEY }, versions };
  }
  Object.assign(entries, built);
  const base = {
    format: 1 as const,
    rootKey: ROOT_KEY,
    sequence,
    generatedAt: "2026-10-18T12:00:00Z",
    extensions: entries,
    ...extra,
  };
  const sig = nacl.sign.detached(registryIndexSigningBytes(base), KEYPAIR.secretKey);
  writeFileSync(join(dir, "index.json"), JSON.stringify({ ...base, signature: encodeBase64(sig) }));
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupRegistryRpcTests() {
  let db: Database;

  let tmp: string;

  beforeEach(() => {
    db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 77);
    tmp = mkdtempSync(join(tmpdir(), "nimbus-registry-rpc-"));
    writeFileSync(join(tmp, "index.json"), JSON.stringify(signedIndex(3)));
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  function call(
    method: string,
    params: unknown,
    o: { gate?: RegistryOwnerGate; fetch?: RegistryFetchBag } = {},
  ) {
    return dispatchRegistryRpc({
      method,
      params,
      db,
      fetch: o.fetch ?? fetchBag(),
      ...(o.gate === undefined ? {} : { ownerGate: o.gate }),
    });
  }

  function pin(name: string, url: string): void {
    insertRegistry(db, {
      name,
      url,
      rootKey: ROOT_KEY,
      rootFingerprint: FINGERPRINT,
      lastSequence: 1,
      lastGeneratedAt: "2026-10-18T12:00:00Z",
      addedAt: 1,
      lastIndexSha256: null,
    });
  }

  return {
    get db() {
      return db;
    },
    get tmp() {
      return tmp;
    },
    call,
    pin,
  };
}

import { afterEach, beforeEach, expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// NOSONAR S1874: the flat manifest signature contract the gateway verifies (I16); see manifest.ts.
import { signManifest } from "@nimbus-dev/sdk"; // NOSONAR S1874
import { create } from "tar";
import { RegistryError, type RegistryErrorCode } from "../errors.ts";
import { publisherKeyFingerprint } from "../fingerprint.ts";
import type { RegistryExtensionEntry, RegistryIndex } from "../index-format.ts";
import { packExtensionDir } from "../pack.ts";
import { emptyIndex, publicKeyFromSeed, signIndex } from "../sign.ts";
import { signTrustStatement, type TrustStatement } from "../trust-statement.ts";
import type { PublishCandidate, RegistryConfig } from "../validate-publish.ts";

export const SEED = new Uint8Array(32).fill(7);
export const OTHER_SEED = new Uint8Array(32).fill(9);
const ROOT_SEED = new Uint8Array(32).fill(3);
export const KEY = Buffer.from(publicKeyFromSeed(SEED)).toString("base64");
export const OTHER_KEY = Buffer.from(publicKeyFromSeed(OTHER_SEED)).toString("base64");
export const ENTRY_SOURCE = "export default 1;\n";
const HEX64 = "a".repeat(64);

export const NS: RegistryConfig = { format: 1, requirePublisherNamespace: true };
export const NO_NS: RegistryConfig = { format: 1, requirePublisherNamespace: false };

export const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
export const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

interface ManifestOpts {
  id?: string;
  version?: string;
  publisherId?: string;
  seed?: Uint8Array;
  extra?: Record<string, unknown>;
  omit?: string[];
  unsigned?: boolean;
}

export async function signedManifest(o: ManifestOpts = {}): Promise<Uint8Array> {
  const seed = o.seed ?? SEED;
  const key = Buffer.from(publicKeyFromSeed(seed)).toString("base64");
  const m: Record<string, unknown> = {
    id: o.id ?? "acme/echo",
    version: o.version ?? "1.0.0",
    name: "Echo",
    entry: "dist/index.js",
    permissions: { network: ["api.example.com"], filesystem: { read: [], write: [] } },
    updateChannel: "stable",
    ...(o.unsigned === true ? {} : { publisher: { id: o.publisherId ?? "acme", key } }),
    ...o.extra,
  };
  for (const k of o.omit ?? []) delete m[k];
  if (o.unsigned !== true) m["signature"] = await signManifest(m, seed); // NOSONAR S1874
  return enc(JSON.stringify(m, null, 2));
}

/** An uncompressed ustar archive built byte by byte, so it can hold names a filesystem cannot. */
export function ustar(entries: { name: string; body: Uint8Array | string }[]): Uint8Array {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const body = Buffer.from(e.body);
    const h = Buffer.alloc(512);
    const put = (off: number, value: string): void => {
      h.write(value, off, "ascii");
    };
    put(0, e.name);
    put(100, "0000644\0");
    put(108, "0000000\0");
    put(116, "0000000\0");
    put(124, `${body.length.toString(8).padStart(11, "0")}\0`);
    put(136, "00000000000\0");
    h.fill(" ", 148, 156);
    put(156, "0");
    put(257, "ustar\0");
    put(263, "00");
    let sum = 0;
    for (const b of h) sum += b;
    put(148, `${sum.toString(8).padStart(6, "0")}\0 `);
    parts.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return new Uint8Array(Buffer.concat(parts));
}

export function request(o: Record<string, unknown> = {}): Uint8Array {
  return enc(
    JSON.stringify({
      id: "acme/echo",
      version: "1.0.0",
      channel: "stable",
      publisherFingerprint: publisherKeyFingerprint(KEY),
      ...o,
    }),
  );
}

export function entryFor(
  id: string,
  publisherId: string,
  key: string,
  versions: string[],
): RegistryExtensionEntry {
  const v: Record<string, RegistryExtensionEntry["versions"][string]> = {};
  for (const version of versions) {
    v[version] = {
      channel: "stable",
      name: id,
      manifest: `extensions/${id}/${version}/manifest.json`,
      manifestSha256: HEX64,
      package: `extensions/${id}/${version}/package.tgz`,
      packageSha256: HEX64,
      packageSizeBytes: 10,
      entryHash: HEX64,
      publishedAt: "2026-10-01T00:00:00.000Z",
    };
  }
  return { publisher: { id: publisherId, key }, versions: v };
}

export async function indexOf(
  extensions: Record<string, RegistryExtensionEntry> = {},
  statements?: TrustStatement[],
): Promise<RegistryIndex> {
  const rootKey = Buffer.from(publicKeyFromSeed(ROOT_SEED)).toString("base64");
  const base = { ...emptyIndex(rootKey), extensions };
  return signIndex(statements === undefined ? base : { ...base, statements }, ROOT_SEED);
}

const ISSUED = "2026-10-26T12:00:00Z";

export function rotateKey(fromSeed: Uint8Array, toKey: string): Promise<TrustStatement> {
  const fromKey = Buffer.from(publicKeyFromSeed(fromSeed)).toString("base64");
  return signTrustStatement(
    {
      kind: "key.rotate",
      issuedAt: ISSUED,
      signerKey: fromKey,
      publisherId: "acme",
      fromKey,
      toKey,
    },
    fromSeed,
  );
}

export function revokeKey(seed: Uint8Array, publisherId = "acme"): Promise<TrustStatement> {
  const key = Buffer.from(publicKeyFromSeed(seed)).toString("base64");
  return signTrustStatement(
    {
      kind: "key.revoke",
      issuedAt: ISSUED,
      signerKey: key,
      publisherId,
      keyFingerprint: publisherKeyFingerprint(key),
      reason: "leaked",
    },
    seed,
  );
}

export async function refusal(p: Promise<unknown>): Promise<RegistryError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof RegistryError) return e;
    throw e;
  }
  throw new Error("expected a RegistryError, got success");
}

export async function expectRefused(
  p: Promise<unknown>,
  code: RegistryErrorCode,
  fragment: string,
): Promise<void> {
  const e = await refusal(p);
  expect(e.code).toBe(code);
  expect(e.detail).toContain(fragment);
}

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupValidatePublishTests() {
  let tmp: string;

  let work: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nimbus-validate-publish-"));
    work = join(tmp, "work");
    mkdirSync(work);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  let dirCount = 0;

  /** An extension dir holding `manifestBytes`, the entry and a README; packed with the real packer. */
  async function packOf(
    manifestBytes: Uint8Array,
    files: Record<string, string> = {},
  ): Promise<Uint8Array> {
    dirCount++;
    const dir = join(tmp, `ext${String(dirCount)}`);
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "dist", "index.js"), ENTRY_SOURCE);
    writeFileSync(join(dir, "README.md"), "hi");
    writeFileSync(join(dir, "nimbus.extension.json"), manifestBytes);
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), body);
    }
    const tgz = join(tmp, `p${String(dirCount)}.tgz`);
    await packExtensionDir(dir, tgz);
    return new Uint8Array(readFileSync(tgz));
  }

  /** A tgz holding exactly `rels` from a fresh dir — bypasses the package file set on purpose. */
  async function rawTgz(manifestBytes: Uint8Array, rels: string[]): Promise<Uint8Array> {
    dirCount++;
    const dir = join(tmp, `raw${String(dirCount)}`);
    for (const rel of rels) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), rel === "nimbus.extension.json" ? manifestBytes : ENTRY_SOURCE);
    }
    const tgz = join(tmp, `r${String(dirCount)}.tgz`);
    await create({ gzip: true, file: tgz, cwd: dir, portable: true }, rels);
    return new Uint8Array(readFileSync(tgz));
  }

  async function candidate(
    o: {
      manifest?: Uint8Array;
      pkg?: Uint8Array;
      req?: Uint8Array;
      dirId?: string;
      dirVersion?: string;
    } = {},
  ): Promise<PublishCandidate> {
    const manifestBytes = o.manifest ?? (await signedManifest());
    return {
      dirId: o.dirId ?? "acme/echo",
      dirVersion: o.dirVersion ?? "1.0.0",
      manifestBytes,
      packageBytes: o.pkg ?? (await packOf(manifestBytes)),
      publishRequestBytes: o.req ?? request(),
    };
  }

  return {
    get work() {
      return work;
    },
    packOf,
    rawTgz,
    candidate,
  };
}

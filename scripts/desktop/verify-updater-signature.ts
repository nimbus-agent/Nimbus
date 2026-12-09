/**
 * Verifies a desktop updater artifact's minisign signature (`<artifact>.sig`, written by
 * `tauri build` with `createUpdaterArtifacts`) against the public key the app pins in
 * `tauri.conf.json` (`plugins.updater.pubkey`), and requires the signed version to be the release's
 * (Phase 9 slice 4a). The installed app rejects an update whose signature fails either check, so a
 * release signed with any other key, or for another version, would strand every install: the
 * release workflow runs this before it uploads anything.
 *
 * Usage: bun scripts/desktop/verify-updater-signature.ts --file <artifact> --version <x.y.z>
 *          [--conf <tauri.conf.json> | --pubkey <minisign .pub file>]
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The DER prefix of an Ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows it. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface PublicKey {
  keyId: Buffer;
  key: Buffer;
}

export interface Signature {
  /** `ED`: the signature covers BLAKE2b-512 of the file (minisign's default). `Ed`: the file. */
  algorithm: "ED" | "Ed";
  keyId: Buffer;
  signature: Buffer;
  trustedComment: string;
  globalSignature: Buffer;
}

function lines(text: string): string[] {
  return text
    .replaceAll("\r\n", "\n")
    .split("\n")
    .filter((l) => l.length > 0);
}

function decodeB64(value: string, what: string): Buffer {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error(`${what} is not base64`);
  return Buffer.from(value, "base64");
}

/** A minisign public key, given as the file's text or as its base64 (Tauri's `pubkey` form). */
export function parsePublicKey(input: string): PublicKey {
  const text = input.trimStart().startsWith("untrusted comment:")
    ? input
    : decodeB64(input.trim(), "the public key").toString("utf8");
  const [comment, body] = lines(text);
  if (comment?.startsWith("untrusted comment:") !== true || body === undefined) {
    throw new Error("the public key is not a minisign public key");
  }
  const raw = decodeB64(body.trim(), "the public key body");
  if (raw.length !== 42 || raw.subarray(0, 2).toString("latin1") !== "Ed") {
    throw new Error("the public key is not an Ed25519 minisign key");
  }
  return { keyId: raw.subarray(2, 10), key: raw.subarray(10) };
}

/** A minisign signature, given as Tauri's `.sig` content (the base64 of the signature file). */
export function parseSignature(input: string): Signature {
  const text = decodeB64(input.trim(), "the signature file").toString("utf8");
  const [comment, body, trusted, global] = lines(text);
  if (
    comment?.startsWith("untrusted comment:") !== true ||
    body === undefined ||
    trusted?.startsWith("trusted comment: ") !== true ||
    global === undefined
  ) {
    throw new Error("the signature is not a minisign signature");
  }
  const raw = decodeB64(body.trim(), "the signature body");
  const algorithm = raw.subarray(0, 2).toString("latin1");
  if (raw.length !== 74 || (algorithm !== "ED" && algorithm !== "Ed")) {
    throw new Error("the signature is not an Ed25519 minisign signature");
  }
  const globalSignature = decodeB64(global.trim(), "the global signature");
  if (globalSignature.length !== 64) throw new Error("the global signature has the wrong length");
  return {
    algorithm,
    keyId: raw.subarray(2, 10),
    signature: raw.subarray(10),
    trustedComment: trusted.slice("trusted comment: ".length),
    globalSignature,
  };
}

/** The `version:` field of a Tauri trusted comment (tab-separated `key:value` pairs). */
export function signedVersion(trustedComment: string): string | undefined {
  for (const field of trustedComment.split("\t")) {
    if (field.startsWith("version:")) return field.slice("version:".length);
  }
  return undefined;
}

function ed25519Verify(key: Buffer, data: Buffer, sig: Buffer): boolean {
  const pub = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, key]),
    format: "der",
    type: "spki",
  });
  return verify(null, data, pub, sig);
}

/** Every check, in order; returns the reason of the first failure, or `null` when all pass. */
export function checkSignature(
  pub: PublicKey,
  sig: Signature,
  artifact: Buffer,
  expectedVersion: string,
): string | null {
  if (!pub.keyId.equals(sig.keyId)) {
    return `signed by key ${hexId(sig.keyId)}, but the app pins key ${hexId(pub.keyId)}`;
  }
  const message =
    sig.algorithm === "ED" ? createHash("blake2b512").update(artifact).digest() : artifact;
  if (!ed25519Verify(pub.key, message, sig.signature)) {
    return "the signature does not match the file";
  }
  const global = Buffer.concat([sig.signature, Buffer.from(sig.trustedComment, "utf8")]);
  if (!ed25519Verify(pub.key, global, sig.globalSignature)) {
    return "the trusted comment's signature does not match";
  }
  const version = signedVersion(sig.trustedComment);
  if (version !== expectedVersion) {
    return `signed for version ${version ?? "(none)"}, expected ${expectedVersion}`;
  }
  return null;
}

/** Minisign prints key ids as the little-endian 64-bit number in hex. */
function hexId(id: Buffer): string {
  return Buffer.from(id).reverse().toString("hex").toUpperCase();
}

export function pubkeyFromConf(confText: string): string {
  const conf: unknown = JSON.parse(confText);
  const pubkey = (conf as { plugins?: { updater?: { pubkey?: unknown } } }).plugins?.updater
    ?.pubkey;
  if (typeof pubkey !== "string" || pubkey.length === 0) {
    throw new Error("tauri.conf.json has no plugins.updater.pubkey");
  }
  return pubkey;
}

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export function main(argv: string[]): number {
  const file = arg(argv, "--file");
  const version = arg(argv, "--version");
  if (file === undefined || version === undefined) {
    console.error(
      "usage: verify-updater-signature.ts --file <artifact> --version <x.y.z> [--conf <path> | --pubkey <path>]",
    );
    return 2;
  }
  try {
    const pubFile = arg(argv, "--pubkey");
    const pubText =
      pubFile === undefined
        ? pubkeyFromConf(
            readFileSync(
              arg(argv, "--conf") ?? join("packages", "ui", "src-tauri", "tauri.conf.json"),
              "utf8",
            ),
          )
        : readFileSync(pubFile, "utf8");
    const reason = checkSignature(
      parsePublicKey(pubText),
      parseSignature(readFileSync(`${file}.sig`, "utf8")),
      readFileSync(file),
      version,
    );
    if (reason !== null) {
      console.error(`::error::${file}: ${reason}`);
      return 1;
    }
    console.log(`${file}: signature verified (version ${version})`);
    return 0;
  } catch (e) {
    console.error(`::error::${file}: ${(e as Error).message}`);
    return 1;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));

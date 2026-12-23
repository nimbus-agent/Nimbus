import { hkdfSync, randomBytes } from "node:crypto";

import {
  AES_GCM_IV_LEN,
  AES_GCM_TAG_LEN,
  aesGcmDecrypt,
  aesGcmEncrypt,
} from "../../util/aes-gcm.ts";
import { isWellFormedVaultKey } from "../key-format.ts";

/**
 * The sealed file's format, with no I/O. One random data key encrypts ONE blob holding every key name
 * and value, so names are not visible either; the data key is wrapped under a key derived from the
 * machine's. Both are bound to the header (version, source, salt) as associated data.
 */
export const MACHINE_KEY_LEN = 32;
const SALT_LEN = 16;
const DEK_LEN = 32;
const VERSION = 1;
const SOURCE = "key-file";

type Sealed = { readonly iv: string; readonly ct: string };

export type SealedFile = {
  readonly version: typeof VERSION;
  readonly source: typeof SOURCE;
  readonly salt: string;
  readonly wrap: Sealed;
  readonly blob: Sealed;
};

/** What an opened store keeps to write itself again: the data key and the header it is wrapped in. */
export type SealedHandle = {
  readonly dek: Uint8Array;
  readonly header: Pick<SealedFile, "version" | "source" | "salt" | "wrap">;
};

/** The file does not open. A wrong key and a changed file look the same, so the text names both. */
export class SealedVaultUnreadableError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "SealedVaultUnreadableError";
  }
}

const WRONG_KEY_OR_CHANGED =
  "The sealed vault did not open: the key is not the one it was made with, or the file was changed.";
const NOT_A_SEALED_FILE =
  "The sealed vault file is damaged: it is not in the format Nimbus writes.";

function toB64(b: Uint8Array): string {
  return Buffer.from(b).toString("base64");
}

function aad(salt: string, part: "wrap" | "blob"): Uint8Array {
  return new TextEncoder().encode(
    `nimbus-sealed-vault|${String(VERSION)}|${SOURCE}|${salt}|${part}`,
  );
}

function deriveKek(machineKey: Uint8Array, salt: string): Uint8Array {
  if (machineKey.length !== MACHINE_KEY_LEN)
    throw new Error("sealed vault: bad machine key length");
  return new Uint8Array(
    hkdfSync(
      "sha256",
      machineKey,
      Buffer.from(salt, "base64"),
      "nimbus sealed vault v1 kek",
      DEK_LEN,
    ),
  );
}

/** Runs `use` with a buffer that must not outlive it, and clears the buffer however `use` ends. */
function withCleared<T>(secret: Uint8Array, use: (secret: Uint8Array) => T): T {
  try {
    return use(secret);
  } finally {
    secret.fill(0);
  }
}

function seal(key: Uint8Array, plaintext: Uint8Array, ad: Uint8Array): Sealed {
  const iv = new Uint8Array(randomBytes(AES_GCM_IV_LEN));
  return { iv: toB64(iv), ct: toB64(aesGcmEncrypt(key, iv, plaintext, ad)) };
}

function unseal(key: Uint8Array, sealed: Sealed, ad: Uint8Array): Uint8Array {
  try {
    return aesGcmDecrypt(
      key,
      Buffer.from(sealed.iv, "base64"),
      Buffer.from(sealed.ct, "base64"),
      ad,
    );
  } catch {
    throw new SealedVaultUnreadableError(WRONG_KEY_OR_CHANGED);
  }
}

export function newSealedHandle(machineKey: Uint8Array): SealedHandle {
  const salt = toB64(new Uint8Array(randomBytes(SALT_LEN)));
  const dek = new Uint8Array(randomBytes(DEK_LEN));
  const wrap = withCleared(deriveKek(machineKey, salt), (kek) => seal(kek, dek, aad(salt, "wrap")));
  return { dek, header: { version: VERSION, source: SOURCE, salt, wrap } };
}

export function encodeSealedFile(
  handle: SealedHandle,
  entries: ReadonlyMap<string, string>,
): string {
  const plaintext = new TextEncoder().encode(JSON.stringify([...entries]));
  const blob = withCleared(plaintext, (p) => seal(handle.dek, p, aad(handle.header.salt, "blob")));
  return `${JSON.stringify({ ...handle.header, blob } satisfies SealedFile)}\n`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Canonical base64 of exactly `len` bytes, or of at least a GCM tag when `len` is undefined. */
function isB64(v: unknown, len?: number): v is string {
  if (typeof v !== "string") return false;
  const raw = Buffer.from(v, "base64");
  if (raw.toString("base64") !== v) return false;
  return len === undefined ? raw.length >= AES_GCM_TAG_LEN : raw.length === len;
}

function parseSealed(v: unknown, ctLen?: number): Sealed {
  if (!isRecord(v) || !isB64(v["iv"], AES_GCM_IV_LEN) || !isB64(v["ct"], ctLen)) {
    throw new SealedVaultUnreadableError(NOT_A_SEALED_FILE);
  }
  return { iv: v["iv"], ct: v["ct"] };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // The parser's own message can quote the text, so it is not carried on.
    throw new SealedVaultUnreadableError(NOT_A_SEALED_FILE);
  }
}

export function parseSealedFile(text: string): SealedFile {
  const v = parseJson(text);
  if (!isRecord(v)) throw new SealedVaultUnreadableError(NOT_A_SEALED_FILE);
  if (typeof v["version"] === "number" && v["version"] > VERSION) {
    throw new SealedVaultUnreadableError(
      "The sealed vault was written by a newer Nimbus. Update Nimbus to open it.",
    );
  }
  if (v["version"] !== VERSION || v["source"] !== SOURCE || !isB64(v["salt"], SALT_LEN)) {
    throw new SealedVaultUnreadableError(NOT_A_SEALED_FILE);
  }
  return {
    version: VERSION,
    source: SOURCE,
    salt: v["salt"],
    wrap: parseSealed(v["wrap"], DEK_LEN + AES_GCM_TAG_LEN),
    blob: parseSealed(v["blob"]),
  };
}

function parseEntries(plaintext: Uint8Array): Map<string, string> {
  const list = parseJson(new TextDecoder().decode(plaintext));
  if (!Array.isArray(list)) throw new SealedVaultUnreadableError(NOT_A_SEALED_FILE);
  const out = new Map<string, string>();
  for (const pair of list as unknown[]) {
    const [k, v] = Array.isArray(pair) ? (pair as unknown[]) : [];
    if (typeof k !== "string" || typeof v !== "string" || !isWellFormedVaultKey(k)) {
      throw new SealedVaultUnreadableError(NOT_A_SEALED_FILE);
    }
    out.set(k, v);
  }
  return out;
}

export function openSealedFile(
  text: string,
  machineKey: Uint8Array,
): { handle: SealedHandle; entries: Map<string, string> } {
  const { blob, ...header } = parseSealedFile(text);
  const dek = withCleared(deriveKek(machineKey, header.salt), (kek) =>
    unseal(kek, header.wrap, aad(header.salt, "wrap")),
  );
  const entries = withCleared(unseal(dek, blob, aad(header.salt, "blob")), parseEntries);
  return { handle: { dek, header }, entries };
}

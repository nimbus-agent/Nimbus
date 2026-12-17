import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  fstatSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import { pipeline } from "node:stream";
import { pipeline as pipelinePromise } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";

/**
 * The backup's index payload (`index.db.enc`): the gzipped SQLite snapshot, encrypted under a
 * subkey of the backup's data key, so the passphrase or the recovery seed opens it as it opens
 * the vault manifest. Streamed in 1 MiB chunks (memory stays near one chunk for any index size),
 * each AES-256-GCM sealed with a nonce of `prefix ‖ counter ‖ last-flag`: reordering fails the
 * counter, truncation fails the last flag (the STREAM construction). Every chunk's AAD is the
 * header, which binds the format version and the index's schema version.
 *
 * Header (42 bytes): magic `NIMBUSIDX1` ‖ version u8 ‖ chunk size u32 ‖ HKDF salt 16 ‖ nonce
 * prefix 7 ‖ schema version u32 (big-endian). Then per chunk: plaintext length u32 ‖ ct ‖ tag 16.
 */

const MAGIC = Buffer.from("NIMBUSIDX1", "ascii");
const FORMAT_VERSION = 1;
export const INDEX_CHUNK_BYTES = 1024 * 1024;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const HEADER_LEN = MAGIC.length + 1 + 4 + 16 + 7 + 4;
const TAG_LEN = 16;
const HKDF_INFO = "nimbus-backup-index-v1";
const MAX_CHUNKS = 0xff_ff_ff_ff;

type Header = { chunkSize: number; salt: Buffer; prefix: Buffer; schemaVersion: number };

function buildHeader(h: Header): Buffer {
  const out = Buffer.alloc(HEADER_LEN);
  let o = MAGIC.copy(out, 0);
  o = out.writeUInt8(FORMAT_VERSION, o);
  o = out.writeUInt32BE(h.chunkSize, o);
  o += h.salt.copy(out, o);
  o += h.prefix.copy(out, o);
  out.writeUInt32BE(h.schemaVersion, o);
  return out;
}

function parseHeader(buf: Buffer): Header {
  if (buf.length !== HEADER_LEN || !buf.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error("index payload: not a Nimbus index payload");
  }
  let o = MAGIC.length;
  const version = buf.readUInt8(o);
  o += 1;
  if (version !== FORMAT_VERSION) {
    throw new Error(`index payload: unsupported format version ${String(version)}`);
  }
  const chunkSize = buf.readUInt32BE(o);
  o += 4;
  if (chunkSize === 0 || chunkSize > MAX_CHUNK_BYTES) {
    throw new Error("index payload: invalid chunk size");
  }
  const salt = Buffer.from(buf.subarray(o, o + 16));
  o += 16;
  const prefix = Buffer.from(buf.subarray(o, o + 7));
  o += 7;
  return { chunkSize, salt, prefix, schemaVersion: buf.readUInt32BE(o) };
}

function indexKey(dek: Uint8Array, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", dek, salt, HKDF_INFO, 32));
}

function nonce(prefix: Buffer, counter: number, last: boolean): Buffer {
  const n = Buffer.alloc(12);
  prefix.copy(n, 0);
  n.writeUInt32BE(counter, 7);
  n.writeUInt8(last ? 1 : 0, 11);
  return n;
}

function writeAll(fd: number, buf: Uint8Array): void {
  let off = 0;
  while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
}

function readExact(fd: number, len: number, pos: number): Buffer {
  const buf = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, pos + got);
    if (n === 0) throw new Error("index payload: truncated");
    got += n;
  }
  return buf;
}

/** Gzips and encrypts `srcPath` (a SQLite snapshot) into a new owner-only `destPath`. */
export async function encryptIndexFile(
  srcPath: string,
  destPath: string,
  dek: Uint8Array,
  schemaVersion: number,
  chunkSize: number = INDEX_CHUNK_BYTES,
): Promise<void> {
  const header = buildHeader({
    chunkSize,
    salt: randomBytes(16),
    prefix: randomBytes(7),
    schemaVersion,
  });
  const { salt, prefix } = parseHeader(header);
  const key = indexKey(dek, salt);
  const fd = openSync(destPath, "wx", 0o600);
  let counter = 0;
  const seal = (plain: Buffer, last: boolean): void => {
    if (counter >= MAX_CHUNKS) throw new Error("index payload: too many chunks");
    const cipher = createCipheriv("aes-256-gcm", key, nonce(prefix, counter, last), {
      authTagLength: TAG_LEN,
    });
    cipher.setAAD(header);
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(plain.length, 0);
    writeAll(fd, len);
    writeAll(fd, ct);
    writeAll(fd, cipher.getAuthTag());
    counter += 1;
  };
  try {
    writeAll(fd, header);
    // pipeline() destroys the gzip stream on a read error, so the loop below rejects.
    const gz = pipeline(createReadStream(srcPath), createGzip(), () => undefined);
    let pending: Buffer | null = null;
    let acc: Buffer = Buffer.alloc(0);
    for await (const piece of gz as AsyncIterable<Buffer>) {
      acc = acc.length === 0 ? piece : Buffer.concat([acc, piece]);
      while (acc.length >= chunkSize) {
        if (pending !== null) seal(pending, false);
        pending = Buffer.from(acc.subarray(0, chunkSize));
        acc = acc.subarray(chunkSize);
      }
    }
    if (acc.length > 0) {
      if (pending !== null) seal(pending, false);
      pending = Buffer.from(acc);
    }
    seal(pending ?? Buffer.alloc(0), true);
  } catch (err) {
    closeSync(fd);
    rmSync(destPath, { force: true });
    throw err;
  }
  closeSync(fd);
}

/** The schema version `encryptIndexFile` bound into the payload's header. */
export function readIndexPayloadSchema(srcPath: string): number {
  const fd = openSync(srcPath, "r");
  try {
    return parseHeader(readExact(fd, HEADER_LEN, 0)).schemaVersion;
  } finally {
    closeSync(fd);
  }
}

/**
 * Decrypts and gunzips `srcPath` into a new owner-only `destPath`. Any failure (wrong key,
 * tampering, reordering, truncation, trailing bytes) throws and removes `destPath`.
 */
export async function decryptIndexFile(
  srcPath: string,
  destPath: string,
  dek: Uint8Array,
): Promise<{ schemaVersion: number }> {
  const fd = openSync(srcPath, "r");
  const gunzip = createGunzip();
  const done = pipelinePromise(gunzip, createWriteStream(destPath, { flags: "wx", mode: 0o600 }));
  try {
    const header = readExact(fd, HEADER_LEN, 0);
    const { chunkSize, salt, prefix, schemaVersion } = parseHeader(header);
    const key = indexKey(dek, salt);
    const size = fstatSync(fd).size;
    let pos = HEADER_LEN;
    let counter = 0;
    let sawLast = false;
    while (pos < size) {
      const len = readExact(fd, 4, pos).readUInt32BE(0);
      if (len > chunkSize) throw new Error("index payload: chunk larger than its header allows");
      const body = readExact(fd, len + TAG_LEN, pos + 4);
      pos += 4 + len + TAG_LEN;
      const last = pos === size;
      const decipher = createDecipheriv("aes-256-gcm", key, nonce(prefix, counter, last), {
        authTagLength: TAG_LEN,
      });
      decipher.setAAD(header);
      decipher.setAuthTag(body.subarray(len));
      const plain = Buffer.concat([decipher.update(body.subarray(0, len)), decipher.final()]);
      counter += 1;
      sawLast = last;
      if (!gunzip.write(plain)) await once(gunzip, "drain");
    }
    if (!sawLast) throw new Error("index payload: truncated");
    gunzip.end();
    await done;
    return { schemaVersion };
  } catch (err) {
    gunzip.destroy();
    await done.catch(() => undefined);
    rmSync(destPath, { force: true });
    throw err;
  } finally {
    closeSync(fd);
  }
}

import { afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decryptIndexFile,
  encryptIndexFile,
  readIndexPayloadSchema,
} from "./index-stream-crypto.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), "nimbus-idx-crypto-"));
  dirs.push(d);
  return d;
}

const CHUNK = 64; // small chunks make the boundaries cheap to test

async function roundTrip(plain: Buffer): Promise<Buffer> {
  const d = scratch();
  const dek = randomBytes(32);
  writeFileSync(join(d, "src"), plain);
  await encryptIndexFile(join(d, "src"), join(d, "enc"), dek, 115, CHUNK);
  expect(readIndexPayloadSchema(join(d, "enc"))).toBe(115);
  const r = await decryptIndexFile(join(d, "enc"), join(d, "out"), dek);
  expect(r.schemaVersion).toBe(115);
  return readFileSync(join(d, "out"));
}

describe("index payload encryption", () => {
  test("round-trips empty, exact-chunk, chunk+1 and multi-chunk inputs", async () => {
    // gzip output sizes vary, so random bytes (incompressible) put the chunk boundaries in play.
    for (const n of [0, 1, CHUNK - 30, CHUNK, CHUNK + 1, 10 * CHUNK + 7]) {
      const plain = randomBytes(n);
      expect((await roundTrip(plain)).equals(plain)).toBe(true);
    }
  });

  async function encrypted(): Promise<{ d: string; dek: Buffer; bytes: Buffer }> {
    const d = scratch();
    const dek = randomBytes(32);
    writeFileSync(join(d, "src"), randomBytes(5 * CHUNK));
    await encryptIndexFile(join(d, "src"), join(d, "enc"), dek, 115, CHUNK);
    return { d, dek, bytes: readFileSync(join(d, "enc")) };
  }

  async function rejects(d: string, dek: Buffer, bytes: Buffer): Promise<void> {
    writeFileSync(join(d, "bad"), bytes);
    await expect(decryptIndexFile(join(d, "bad"), join(d, "out"), dek)).rejects.toThrow();
    expect(existsSync(join(d, "out"))).toBe(false);
  }

  test("refuses a wrong key, a changed header, a flipped byte, truncation and trailing bytes", async () => {
    const { d, dek, bytes } = await encrypted();
    await rejects(d, randomBytes(32), bytes);
    const header = Buffer.from(bytes);
    header.writeUInt32BE(114, 38); // the bound schema version
    await rejects(d, dek, header);
    const flipped = Buffer.from(bytes);
    flipped[60] = (flipped[60] ?? 0) ^ 1;
    await rejects(d, dek, flipped);
    const recordLen = 4 + CHUNK + 16;
    await rejects(d, dek, bytes.subarray(0, 42 + recordLen)); // cut at a record boundary
    await rejects(d, dek, bytes.subarray(0, bytes.length - 3));
    await rejects(d, dek, Buffer.concat([bytes, Buffer.from([0, 0, 0, 0])]));
    await rejects(d, dek, bytes.subarray(0, 42)); // header only
  });

  test("refuses swapped chunks", async () => {
    const { d, dek, bytes } = await encrypted();
    const recordLen = 4 + CHUNK + 16;
    const a = bytes.subarray(42, 42 + recordLen);
    const b = bytes.subarray(42 + recordLen, 42 + 2 * recordLen);
    const swapped = Buffer.concat([
      bytes.subarray(0, 42),
      b,
      a,
      bytes.subarray(42 + 2 * recordLen),
    ]);
    await rejects(d, dek, swapped);
  });

  test("refuses an unknown format version, a zero or oversized chunk size and an oversized chunk", async () => {
    const { d, dek, bytes } = await encrypted();
    const version = Buffer.from(bytes);
    version.writeUInt8(2, 10);
    await rejects(d, dek, version);
    const zero = Buffer.from(bytes);
    zero.writeUInt32BE(0, 11);
    await rejects(d, dek, zero);
    const huge = Buffer.from(bytes);
    huge.writeUInt32BE(16 * 1024 * 1024 + 1, 11);
    await rejects(d, dek, huge);
    const longChunk = Buffer.from(bytes);
    longChunk.writeUInt32BE(CHUNK + 1, 42); // the first record's length field
    await rejects(d, dek, longChunk);
  });

  test("readIndexPayloadSchema refuses a file shorter than the header", () => {
    const d = scratch();
    writeFileSync(join(d, "short"), Buffer.from("NIMBUSIDX1"));
    expect(() => readIndexPayloadSchema(join(d, "short"))).toThrow("truncated");
  });

  test("encrypt removes its output when the source cannot be read", async () => {
    const d = scratch();
    await expect(
      encryptIndexFile(join(d, "missing"), join(d, "enc"), randomBytes(32), 115, CHUNK),
    ).rejects.toThrow();
    expect(existsSync(join(d, "enc"))).toBe(false);
  });

  test("refuses a file that is not a payload", async () => {
    const d = scratch();
    await rejects(d, randomBytes(32), Buffer.from("SQLite format 3\u0000 and more"));
  });
});

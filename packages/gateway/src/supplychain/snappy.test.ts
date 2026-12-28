import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { decodeSnappy } from "./snappy.ts";

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const decode = (bytes: readonly number[], max = 1000) => decodeSnappy(Uint8Array.from(bytes), max);

/** The length in front, as Snappy writes it. */
function varint(n: number): number[] {
  const out: number[] = [];
  let rest = n;
  while (rest >= 0x80) {
    out.push((rest % 128) + 128);
    rest = Math.floor(rest / 128);
  }
  return [...out, rest];
}

/** A small encoder: greedy 4-byte matches as 2-byte copies, everything else as literals. */
function encode(data: Uint8Array): Uint8Array {
  const out: number[] = varint(data.length);
  const seen = new Map<string, number>();
  let literalFrom = 0;
  const flush = (to: number) => {
    for (let at = literalFrom; at < to; ) {
      const length = Math.min(to - at, 60_000);
      if (length <= 60) out.push((length - 1) << 2);
      else out.push(61 << 2, (length - 1) & 0xff, (length - 1) >> 8);
      out.push(...data.subarray(at, at + length));
      at += length;
    }
  };
  let at = 0;
  while (at + 4 <= data.length) {
    const key = data.subarray(at, at + 4).join();
    const from = seen.get(key);
    seen.set(key, at);
    if (from === undefined || at - from > 0xffff) {
      at += 1;
      continue;
    }
    flush(at);
    let length = 4;
    while (length < 64 && at + length < data.length && data[from + length] === data[at + length]) {
      length += 1;
    }
    out.push(((length - 1) << 2) | 2, (at - from) & 0xff, (at - from) >> 8);
    at += length;
    literalFrom = at;
  }
  flush(data.length);
  return Uint8Array.from(out);
}

describe("decodeSnappy", () => {
  test("decodes a real attestation bundle as GitHub stores it", () => {
    const stored = readFileSync(
      join(import.meta.dir, "..", "sigstore", "__fixtures__", "gh-cli-slsa.json.sz"),
    );
    const bundle = JSON.parse(new TextDecoder().decode(decodeSnappy(stored, 1024 * 1024))) as {
      mediaType: string;
    };
    expect(bundle.mediaType).toStartWith("application/vnd.dev.sigstore.bundle");
  });

  test("gives back what was encoded, over many shapes of input", () => {
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let round = 0; round < 300; round += 1) {
      const alphabet = 1 + next(6);
      const data = Uint8Array.from({ length: next(2000) }, () => 97 + next(alphabet));
      expect(decodeSnappy(encode(data), 2000)).toEqual(data);
    }
    const long = Uint8Array.from({ length: 70_000 }, (_, i) => (i * i) % 251);
    expect(decodeSnappy(encode(long), 70_000)).toEqual(long);
  });

  test("reads every kind of copy, and one that overlaps itself", () => {
    // "ab", then a 1-byte-offset copy of 8 from 2 back.
    expect(decode([10, 1 << 2, 97, 98, (4 << 2) | 1, 2])).toEqual(text("ababababab"));
    expect(decode([6, 1 << 2, 97, 98, (3 << 2) | 2, 1, 0])).toEqual(text("abbbbb"));
    expect(decode([4, 1 << 2, 97, 98, (1 << 2) | 3, 2, 0, 0, 0])).toEqual(text("abab"));
    expect(decode([0])).toEqual(new Uint8Array());
  });

  test("refuses input that is not whole or not consistent", () => {
    const bad: ReadonlyArray<readonly [readonly number[], string]> = [
      [[], "bad length"],
      [[0x80, 0x80, 0x80, 0x80, 0x80, 1], "bad length"],
      [[...varint(1001), 0, 97], "too large"],
      [[6, 1 << 2, 97, 98, (3 << 2) | 2, 0, 0], "bad offset"],
      [[6, 1 << 2, 97, 98, (3 << 2) | 2, 3, 0], "bad offset"],
      [[6, 1 << 2, 97, 98, (3 << 2) | 2, 1], "input ends early"],
      [[3, 2 << 2, 97, 98], "input ends early"],
      [[1, 1 << 2, 97, 98], "output overruns"],
      [[3, 1 << 2, 97, 98], "output ends early"],
      [[2, 1 << 2, 97, 98, 0], "output overruns"],
      [[2, 61 << 2, 1], "input ends early"],
    ];
    for (const [bytes, message] of bad) expect(() => decode(bytes)).toThrow(message);
  });
});

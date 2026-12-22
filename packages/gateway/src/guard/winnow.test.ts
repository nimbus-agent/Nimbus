import { expect, test } from "bun:test";

import {
  compareHashBytes,
  GUARD_GUARANTEED_MATCH_WORDS,
  GUARD_TEXT_RUN_WORDS,
  GUARD_WINNOW_WINDOW,
  winnowRunHashes,
} from "./winnow.ts";

const h = (...bytes: number[]): Uint8Array => Uint8Array.from(bytes);
const vals = (hs: Uint8Array[]): number[] => hs.map((x) => x[0] ?? -1);

test("the constants: window 4 over 8-word runs guarantees 11 words", () => {
  expect(GUARD_WINNOW_WINDOW).toBe(4);
  expect(GUARD_TEXT_RUN_WORDS).toBe(8);
  expect(GUARD_GUARANTEED_MATCH_WORDS).toBe(11);
});

test("bytes compare lexicographically, a prefix first", () => {
  expect(compareHashBytes(h(1, 9), h(2, 0))).toBeLessThan(0);
  expect(compareHashBytes(h(2, 0), h(1, 9))).toBeGreaterThan(0);
  expect(compareHashBytes(h(1, 2), h(1, 2))).toBe(0);
  expect(compareHashBytes(h(1), h(1, 0))).toBeLessThan(0);
});

test("keeps the minimum of each window of four, once", () => {
  // Windows: [7 3 9 5]->3, [3 9 5 8]->3, [9 5 8 6]->5, [5 8 6 2]->2, [8 6 2 4]->2
  const out = winnowRunHashes([h(7), h(3), h(9), h(5), h(8), h(6), h(2), h(4)]);
  expect(vals(out)).toEqual([3, 5, 2]);
});

test("ties go to the rightmost, and an equal value picked again is stored once", () => {
  const a = h(1);
  const b = h(1);
  const out = winnowRunHashes([h(5), a, h(6), b, h(7), h(8), h(9)], 4);
  expect(out).toHaveLength(1);
  expect(out[0]).toBe(b);
});

test("fewer hashes than a window form one window; none gives none", () => {
  expect(vals(winnowRunHashes([h(4), h(2), h(3)]))).toEqual([2]);
  expect(winnowRunHashes([])).toEqual([]);
});

test("a window below 1 keeps every distinct hash", () => {
  expect(vals(winnowRunHashes([h(4), h(2), h(4)], 0))).toEqual([4, 2]);
  expect(vals(winnowRunHashes([h(4), h(2)], Number.NaN))).toEqual([4, 2]);
});

test("every window of w consecutive hashes holds a kept one", () => {
  let seed = 12345;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % 256;
  };
  const hashes = Array.from({ length: 300 }, () => h(rnd(), rnd()));
  const hex = (x: Uint8Array): string => Buffer.from(x).toString("hex");
  const kept = new Set(winnowRunHashes(hashes).map(hex));
  expect(kept.size).toBeLessThan(hashes.length / 2);
  for (let s = 0; s + GUARD_WINNOW_WINDOW <= hashes.length; s++) {
    const win = hashes.slice(s, s + GUARD_WINNOW_WINDOW);
    expect(win.some((x) => kept.has(hex(x)))).toBe(true);
  }
});

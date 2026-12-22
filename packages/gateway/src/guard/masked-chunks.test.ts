import { describe, expect, test } from "bun:test";

import { extractIdentifiers } from "./extract.ts";

import {
  CHUNK_HOLD_HARD_LIMIT,
  CHUNK_HOLD_LIMIT,
  CHUNK_HOLD_TAIL,
  CHUNK_RECHECK_STEP,
  type CutSpan,
  flushPoint,
  MaskedChunkStream,
  safeCut,
} from "./masked-chunks.ts";

function sink(owner: { now: boolean }): { sent: string[]; stream: MaskedChunkStream } {
  const sent: string[] = [];
  return {
    sent,
    stream: new MaskedChunkStream(
      (t) => sent.push(t),
      () => owner.now,
    ),
  };
}

describe("MaskedChunkStream (I67 ruling F-1)", () => {
  test("the owner's connection gets each token as it comes", () => {
    const { sent, stream } = sink({ now: true });
    for (const t of ["ja", "ne@cust", ".com", ""]) stream.push(t);
    stream.end();
    expect(sent).toEqual(["ja", "ne@cust", ".com", ""]);
  });

  test("another connection gets text only through each line break, and the rest at the end", () => {
    const { sent, stream } = sink({ now: false });
    stream.push("mail ja");
    stream.push("ne@cust.com\nand +1 41");
    expect(sent).toEqual(["mail jane@cust.com\n"]);
    stream.push("5 555 0100\n\nbye");
    expect(sent).toEqual(["mail jane@cust.com\n", "and +1 415 555 0100\n\n"]);
    stream.end();
    stream.end();
    expect(sent).toEqual(["mail jane@cust.com\n", "and +1 415 555 0100\n\n", "bye"]);
  });

  test("a kind declared mid-stream is read at the next token: held text goes out with it", () => {
    const owner = { now: false };
    const { sent, stream } = sink(owner);
    stream.push("held ");
    owner.now = true;
    stream.push("now");
    expect(sent).toEqual(["held now"]);
  });

  test("past the limit with no line break, all but the tail goes out, never cutting a value", () => {
    const { sent, stream } = sink({ now: false });
    const filler = "x ".repeat(CHUNK_HOLD_LIMIT / 2);
    stream.push(filler);
    expect(sent).toEqual([]);
    // The cut would fall inside the email: it moves back to the email's start.
    const tail = `${"y".repeat(CHUNK_HOLD_TAIL - 10)} `;
    stream.push(`jane@cust.com ${tail}`);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.endsWith("x ")).toBe(true);
    stream.end();
    expect(sent[1]?.startsWith("jane@cust.com")).toBe(true);
    expect(sent.join("")).toBe(`${filler}jane@cust.com ${tail}`);
  });
});

describe("flushPoint and safeCut", () => {
  test("a cut inside a phone run or a 3-word name moves to its start", () => {
    const text = "call +1 415 555 0100 now";
    expect(safeCut(text, text.indexOf("555"))).toBe(text.indexOf("+1"));
    expect(safeCut("met Mary Ann Smith today", 10)).toBe(4);
    expect(safeCut("plain words only", 5)).toBe(5);
  });

  test("short text with no line break is held; a line break flushes through it", () => {
    expect(flushPoint("abc")).toBe(0);
    expect(flushPoint("a\nb\nc")).toBe(4);
  });

  test("stated bound: past the hard limit with no safe cut, the cut is at the tail", () => {
    const run = "Aa ".repeat(Math.ceil(CHUNK_HOLD_HARD_LIMIT / 3) + 1);
    expect(flushPoint(run.slice(0, CHUNK_HOLD_LIMIT + 10))).toBe(0);
    expect(flushPoint(run)).toBe(run.length - CHUNK_HOLD_TAIL);
  });
});

// N-1: on a long line of chained Title Case names, the cut search must not be quadratic or rerun per token.
describe("safe-cut cost on chained candidates (N-1)", () => {
  const run = "Aa ".repeat(Math.ceil(CHUNK_HOLD_HARD_LIMIT / 3) + 1);

  test("safeCut reads each candidate's span O(log n) times, never once per backward move", () => {
    const cands = extractIdentifiers(run);
    const n = cands.length;
    expect(n).toBeGreaterThan(1000);
    let reads = 0;
    const counted: CutSpan[] = cands.map(
      (c) =>
        new Proxy(c, {
          get(target, key, receiver) {
            if (key === "start" || key === "end") reads++;
            return Reflect.get(target, key, receiver);
          },
        }),
    );
    // The chained windows move the cut all the way back: the old fixed-point rescan read ~n^2 spans here.
    expect(safeCut(run, run.length - CHUNK_HOLD_TAIL, counted)).toBe(0);
    expect(reads).toBeLessThanOrEqual(n * (2 * Math.ceil(Math.log2(n)) + 4));
  });

  test("a stream searches again only after CHUNK_RECHECK_STEP more characters, not on every token", () => {
    let searches = 0;
    const counting: typeof safeCut = (text, at) => {
      searches++;
      return safeCut(text, at);
    };
    const sent: string[] = [];
    const stream = new MaskedChunkStream(
      (t) => sent.push(t),
      () => false,
      counting,
    );
    const text = run.repeat(3);
    let tokens = 0;
    for (let i = 0; i < text.length; i += 3) {
      stream.push(text.slice(i, i + 3));
      tokens++;
    }
    stream.end();
    expect(sent.join("")).toBe(text);
    // One search on reaching the limit, then one per step, per hard-limit cycle (3 cycles here).
    const perCycle = Math.ceil((CHUNK_HOLD_HARD_LIMIT - CHUNK_HOLD_LIMIT) / CHUNK_RECHECK_STEP) + 2;
    expect(searches).toBeLessThanOrEqual(4 * perCycle);
    expect(tokens).toBeGreaterThan(40 * perCycle);
  });
});

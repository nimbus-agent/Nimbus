import { describe, expect, test } from "bun:test";

import {
  CHUNK_HOLD_HARD_LIMIT,
  CHUNK_HOLD_LIMIT,
  CHUNK_HOLD_TAIL,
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

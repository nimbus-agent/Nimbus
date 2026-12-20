import { describe, expect, test } from "bun:test";
import { parseExtractReply } from "./pdf-extract-reply.ts";

const BUDGET = 32_768;
const GOOD = { text: "hello", numPages: 2, pagesRead: 2, stoppedEarly: false };
const FAILED = { ok: false, error: "extract_failed" } as const;

function parse(v: unknown): ReturnType<typeof parseExtractReply> {
  return parseExtractReply(JSON.stringify(v), BUDGET);
}

describe("parseExtractReply", () => {
  test("a valid reply passes through", () => {
    expect(parse(GOOD)).toEqual({ ok: true, ...GOOD });
    expect(parse({ ...GOOD, infoTitle: "Q3" })).toEqual({ ok: true, ...GOOD, infoTitle: "Q3" });
  });

  test("a trailing newline is fine", () => {
    expect(parseExtractReply(`${JSON.stringify(GOOD)}\n`, BUDGET).ok).toBe(true);
  });

  test.each([
    ["numPages -1", { ...GOOD, numPages: -1 }],
    ["numPages 1.5", { ...GOOD, numPages: 1.5 }],
    ["numPages a string", { ...GOOD, numPages: "2" }],
    ["pagesRead unsafe", { ...GOOD, pagesRead: 2 ** 60, numPages: 2 ** 60 }],
    ["text 123", { ...GOOD, text: 123 }],
    ["pagesRead > numPages", { ...GOOD, pagesRead: 3 }],
    ["stoppedEarly not a boolean", { ...GOOD, stoppedEarly: "no" }],
    ["infoTitle not a string", { ...GOOD, infoTitle: 7 }],
    ["missing field", { text: "", numPages: 0, pagesRead: 0 }],
    ["the role's own failure", { error: "extract_failed" }],
    ["an array", [GOOD]],
    ["null", null],
  ])("%s is extract_failed", (_name, v) => {
    expect(parse(v)).toEqual(FAILED);
  });

  test("non-JSON is extract_failed", () => {
    expect(parseExtractReply("not json", BUDGET)).toEqual(FAILED);
  });

  test("two JSON documents are extract_failed", () => {
    expect(parseExtractReply('{"text":""}{"text":""}', BUDGET)).toEqual(FAILED);
  });

  test("control characters are stripped from text and title; tab and newlines stay", () => {
    const r = parse({ ...GOOD, text: "a\u0000b\u001Fc\u007F\td\ne\r", infoTitle: "T\u0007i" });
    if (!r.ok) throw new Error("expected ok");
    expect(r.text).toBe("abc\td\ne\r");
    expect(r.infoTitle).toBe("Ti");
  });

  test("text is cut to the budget, the title to 300", () => {
    const r = parse({ ...GOOD, text: "x".repeat(40_000), infoTitle: "t".repeat(400) });
    if (!r.ok) throw new Error("expected ok");
    expect(r.text).toHaveLength(BUDGET);
    expect(r.infoTitle?.length).toBe(300);
  });

  test("a real __proto__ key is an own property and is ignored", () => {
    const raw = `{"__proto__":{"text":"x"},${JSON.stringify(GOOD).slice(1)}`;
    expect(parseExtractReply(raw, BUDGET)).toEqual({ ok: true, ...GOOD });
    expect(
      parseExtractReply(
        '{"__proto__":{"text":"x","numPages":0,"pagesRead":0,"stoppedEarly":false}}',
        BUDGET,
      ),
    ).toEqual(FAILED);
  });

  test("extra keys are ignored", () => {
    expect(parse({ ...GOOD, evil: { nested: true }, __proto__x: 1 })).toEqual({
      ok: true,
      ...GOOD,
    });
  });
});

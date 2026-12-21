import { describe, expect, test } from "bun:test";
import { extractIdentifiers, extractNameFields, extractTextRuns } from "./extract.ts";

const ofKind = (text: string, kind: string) =>
  extractIdentifiers(text).filter((c) => c.kind === kind);

describe("extractIdentifiers", () => {
  test("emails are lower-cased and offsets exclude angle brackets", () => {
    const text = "Mail Jane@X.com or <jane@x.com>";
    const emails = ofKind(text, "email");
    expect(emails.map((c) => c.norm)).toEqual(["jane@x.com", "jane@x.com"]);
    expect(text.slice(emails[0]?.start, emails[0]?.end)).toBe("Jane@X.com");
    expect(text.slice(emails[1]?.start, emails[1]?.end)).toBe("jane@x.com");
  });

  test("a phone number is normalised to digits", () => {
    const text = "call +1 (415) 555-0100 now";
    const phones = ofKind(text, "phone");
    expect(phones).toHaveLength(1);
    expect(phones[0]?.norm).toBe("14155550100");
    expect(text.slice(phones[0]?.start, phones[0]?.end)).toBe("+1 (415) 555-0100");
  });

  test("8 digits and 16 digits are not phones", () => {
    expect(ofKind("order 12345678", "phone")).toHaveLength(0);
    expect(ofKind("id 1234567890123456", "phone")).toHaveLength(0);
  });

  test("digits inside an email are not a phone", () => {
    expect(ofKind("jane1234567890@x.com", "phone")).toHaveLength(0);
  });

  test("two capitalized words are a name candidate", () => {
    const text = "Jane Doe wrote";
    const names = ofKind(text, "name");
    expect(names.map((c) => c.norm)).toEqual(["jane doe"]);
    expect(text.slice(names[0]?.start, names[0]?.end)).toBe("Jane Doe");
  });

  test("every 2- and 3-word window of consecutive capitalized words", () => {
    const names = ofKind("Please Let Me Know", "name").map((c) => c.norm);
    expect(names).toEqual(["please let", "please let me", "let me", "let me know", "me know"]);
  });

  test("apostrophes and hyphens stay inside a name word", () => {
    expect(ofKind("O'Brien Smith-Jones", "name").map((c) => c.norm)).toEqual([
      "o'brien smith-jones",
    ]);
  });

  test("a lower-case word breaks the chain; a newline does too", () => {
    expect(ofKind("Jane and Doe", "name")).toHaveLength(0);
    expect(ofKind("Jane\nDoe", "name")).toHaveLength(0);
  });
});

describe("extractNameFields", () => {
  test("any capitalization, whitespace collapsed", () => {
    expect(extractNameFields(["Jane  DOE"]).map((c) => c.norm)).toEqual(["jane doe"]);
  });
  test("a single word gives nothing", () => {
    expect(extractNameFields(["Cher"])).toEqual([]);
  });
  test("four words give nothing; three do", () => {
    expect(extractNameFields(["a b c d"])).toEqual([]);
    expect(extractNameFields(["ann bo cy"]).map((c) => c.norm)).toEqual(["ann bo cy"]);
  });
  test("candidates have kind name", () => {
    expect(extractNameFields(["Jane Doe"])[0]?.kind).toBe("name");
  });
});

describe("extractTextRuns", () => {
  test("9 words give 2 runs of 8", () => {
    const runs = extractTextRuns("One two three four five six seven eight nine.");
    expect(runs).toHaveLength(2);
    expect(runs[0]?.norm).toBe("one two three four five six seven eight");
    expect(runs[1]?.norm).toBe("two three four five six seven eight nine");
    expect(runs[0]?.kind).toBe("text");
  });
  test("7 words give none", () => {
    expect(extractTextRuns("one two three four five six seven")).toEqual([]);
  });
  test("offsets index the original text and punctuation is dropped", () => {
    const text = "  Hi, there! a b c d e f g";
    const runs = extractTextRuns(text);
    expect(runs[0]?.norm).toBe("hi there a b c d e f");
    expect(text.slice(runs[0]?.start, runs[0]?.end)).toBe("Hi, there! a b c d e f");
  });
});

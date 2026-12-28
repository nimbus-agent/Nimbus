import { describe, expect, test } from "bun:test";
import {
  extractIdentifiers,
  extractNameFields,
  extractTextRuns,
  NAME_WORD_RE,
  overlaps,
  PHONE_RUN_RE,
} from "./extract.ts";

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
    expect(phones.map((c) => c.norm)).toEqual(["14155550100", "4155550100"]);
    expect(text.slice(phones[0]?.start, phones[0]?.end)).toBe("+1 (415) 555-0100");
    expect(text.slice(phones[1]?.start, phones[1]?.end)).toBe("415) 555-0100");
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

describe("extractIdentifiers: review fixes", () => {
  test("a possessive does not join the name word (straight and curly)", () => {
    for (const apos of ["'", "\u2019"]) {
      const text = `Jane Doe${apos}s invoice`;
      const names = ofKind(text, "name");
      expect(names.map((c) => c.norm)).toEqual(["jane doe"]);
      expect(text.slice(names[0]?.start, names[0]?.end)).toBe("Jane Doe");
    }
  });
  test("a 3-word window whose last word is possessive", () => {
    const text = "Mary Jane Doe's cat";
    const norms = ofKind(text, "name").map((c) => c.norm);
    expect(norms).toContain("mary jane doe");
    const w = ofKind(text, "name").find((c) => c.norm === "mary jane doe");
    expect(text.slice(w?.start, w?.end)).toBe("Mary Jane Doe");
  });
  test("an apostrophe inside a name still joins (O'Sullivan)", () => {
    expect(ofKind("Pat O'Sullivan", "name").map((c) => c.norm)).toEqual(["pat o'sullivan"]);
  });
  test("NFD and NFC input give equal norms; NFD offsets slice the original", () => {
    const nfc = "Jos\u00e9 \u00c1lvarez wrote";
    const nfd = nfc.normalize("NFD");
    const a = ofKind(nfc, "name");
    const b = ofKind(nfd, "name");
    expect(a.map((c) => c.norm)).toEqual(["jos\u00e9 \u00e1lvarez"]);
    expect(b.map((c) => c.norm)).toEqual(a.map((c) => c.norm));
    expect(nfd.slice(b[0]?.start, b[0]?.end)).toBe("Jose\u0301 A\u0301lvarez");
  });
  test("en dash and non-breaking hyphen join a name word", () => {
    expect(ofKind("Smith\u2013Jones Ann", "name").map((c) => c.norm)).toContain(
      "smith\u2013jones ann",
    );
    expect(ofKind("Anne\u2011Marie Doe", "name").map((c) => c.norm)).toContain(
      "anne\u2011marie doe",
    );
  });
  test("a trailing-period email drops the period", () => {
    const text = "mail jane@x.com.";
    const e = ofKind(text, "email");
    expect(e.map((c) => c.norm)).toEqual(["jane@x.com"]);
    expect(text.slice(e[0]?.start, e[0]?.end)).toBe("jane@x.com");
  });
  test("two adjacent phones", () => {
    const text = "call 415 555 0100 or 212 555 0199";
    const p = ofKind(text, "phone");
    expect(p.map((c) => c.norm)).toEqual(["4155550100", "2125550199"]);
    expect(text.slice(p[0]?.start, p[0]?.end)).toBe("415 555 0100");
    expect(text.slice(p[1]?.start, p[1]?.end)).toBe("212 555 0199");
  });
  test("a quantity after a phone does not hide the phone", () => {
    const text = "415 555 0100 2 items";
    const norms = ofKind(text, "phone").map((c) => c.norm);
    expect(norms).toContain("4155550100");
    expect(norms).toContain("41555501002");
    const p = ofKind(text, "phone").find((c) => c.norm === "4155550100");
    expect(text.slice(p?.start, p?.end)).toBe("415 555 0100");
  });
  test("a run over 15 digits yields its longest clean prefix", () => {
    expect(ofKind("123 456 7890 123456", "phone").map((c) => c.norm)).toEqual(["1234567890"]);
  });
});

describe("extractIdentifiers: second review fixes", () => {
  test.each([
    ["+1 415 555 0100", "14155550100", "4155550100", "415 555 0100"],
    ["+44 20 7946 0958", "442079460958", "2079460958", "20 7946 0958"],
  ])("%s gives the full and the last-10 form", (text, full, local, slice) => {
    const p = ofKind(`call ${text} now`, "phone");
    expect(p.map((c) => c.norm)).toEqual([full, local]);
    const t = `call ${text} now`;
    expect(t.slice(p[0]?.start, p[0]?.end)).toBe(text);
    expect(t.slice(p[1]?.start, p[1]?.end)).toBe(slice);
  });
  test("a 10-digit number gives only one candidate", () => {
    expect(ofKind("415 555 0100", "phone")).toHaveLength(1);
  });
  test("'s before an in-word joiner stays in the name word", () => {
    expect(ofKind("Ann Smith's-Jones", "name").map((c) => c.norm)).toEqual(["ann smith's-jones"]);
  });
  test("a possessive before punctuation still ends the name", () => {
    const text = "Jane Doe's.";
    const n = ofKind(text, "name");
    expect(n.map((c) => c.norm)).toEqual(["jane doe"]);
    expect(text.slice(n[0]?.start, n[0]?.end)).toBe("Jane Doe");
  });
  test("a possessive before a dangling joiner ends the name (D1)", () => {
    for (const text of ["Jane Doe's- x", "Jane Doe's\u2013", "Jane Doe's' x"]) {
      const n = ofKind(text, "name");
      expect(n.map((c) => c.norm)).toEqual(["jane doe"]);
      expect(text.slice(n[0]?.start, n[0]?.end)).toBe("Jane Doe");
    }
  });
  test("a number written (+1)... is sliced from its opening parenthesis (D2)", () => {
    const text = "call (+1)415-555-0100 now";
    const p = ofKind(text, "phone");
    expect(p.map((c) => c.norm)).toEqual(["14155550100", "4155550100"]);
    expect(text.slice(p[0]?.start, p[0]?.end)).toBe("(+1)415-555-0100");
    expect(text.slice(p[1]?.start, p[1]?.end)).toBe("415-555-0100");
    const plain = "call (415) 555-0100 now";
    const q = ofKind(plain, "phone");
    expect(plain.slice(q[0]?.start, q[0]?.end)).toBe("(415) 555-0100");
  });
});

describe("extractIdentifiers: overlap with emails (binary search, M-10)", () => {
  test("phones and names inside any of many emails are dropped; those between them are kept", () => {
    const parts: string[] = [];
    for (let i = 0; i < 500; i++) parts.push(`u${i}@x.com`);
    parts.splice(250, 0, "5551234567@Jane.Doe.com Mary Ann 4155550100");
    const text = parts.join(" ");
    expect(ofKind(text, "email")).toHaveLength(501);
    expect(ofKind(text, "phone").map((c) => c.norm)).toEqual(["4155550100"]);
    expect(ofKind(text, "name").map((c) => c.norm)).toEqual(["mary ann"]);
  });

  test("each overlap check reads O(log n) email spans, never all of them", () => {
    const n = 100_000;
    const spans = Array.from({ length: n }, (_, i) => ({ start: i * 10, end: i * 10 + 5 }));
    let reads = 0;
    const counted = new Proxy(spans, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    const probes: Array<[number, number, boolean]> = [
      [0, 1, true],
      [6, 9, false],
      [n * 10 - 7, n * 10 - 4, true],
      [n * 10, n * 10 + 3, false],
      [500_003, 500_007, true],
    ];
    for (const [start, end, hit] of probes) {
      reads = 0;
      expect(overlaps({ start, end }, counted)).toBe(hit);
      // A binary search over 100,000 spans: at most ceil(log2(n)) + 2 element reads.
      expect(reads).toBeLessThanOrEqual(Math.ceil(Math.log2(n)) + 2);
    }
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
  test("edge punctuation is stripped from each word", () => {
    expect(extractNameFields(["Doe, Jane"]).map((c) => c.norm)).toEqual(["doe jane"]);
    const v = "Jane Doe.";
    const c = extractNameFields([v]);
    expect(c.map((x) => x.norm)).toEqual(["jane doe"]);
    expect(v.slice(c[0]?.start, c[0]?.end)).toBe("Jane Doe");
  });
  test("NFD and NFC name fields hash alike", () => {
    const nfc = "Jos\u00e9 \u00c1lvarez";
    expect(extractNameFields([nfc.normalize("NFD")])[0]?.norm).toBe(
      extractNameFields([nfc])[0]?.norm,
    );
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
  test("NFD and NFC text give equal norms and NFD offsets slice the original", () => {
    const nfc = "caf\u00e9 one two three four five six seven";
    const nfd = nfc.normalize("NFD");
    const a = extractTextRuns(nfc);
    const b = extractTextRuns(nfd);
    expect(b.map((c) => c.norm)).toEqual(a.map((c) => c.norm));
    expect(nfd.slice(b[0]?.start, b[0]?.end)).toBe(nfd);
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

describe("the phone and name patterns, built from named parts", () => {
  const found = (re: RegExp, text: string): string[] => [...text.matchAll(re)].map((m) => m[0]);

  test("they are, character for character, the patterns written whole", () => {
    expect(PHONE_RUN_RE.source).toBe(/(?:\(?\+|\()?\d+(?:(?:[ .-]?\(|\)[ .-]?|[ .-])\d+)*/.source);
    expect(PHONE_RUN_RE.flags).toBe("g");
    expect(NAME_WORD_RE.source).toBe(
      /\p{Lu}[\p{L}\p{M}]*(?:(?:['\u2019](?![sS](?![\p{L}\p{M}]|['\u2019\u2011\u2013-][\p{L}\p{M}]))|[-\u2011\u2013])[\p{L}\p{M}]+)*/u
        .source,
    );
    expect(NAME_WORD_RE.flags).toBe("gu");
  });

  test.each([
    ["(+1)415", ["(+1)415"]],
    ["(1) 2", ["(1) 2"]],
    ["+1(2)-3.4 5", ["+1(2)-3.4 5"]],
    ["1 (2", ["1 (2"]],
    ["1--2", ["1", "2"]],
    ["1  2", ["1", "2"]],
    ["1) (2", ["1", "(2"]],
    ["++1", ["+1"]],
    ["(+)1", ["1"]],
  ])("digit runs of %j", (text, runs) => {
    expect(found(PHONE_RUN_RE, text)).toEqual(runs);
  });

  test.each([
    ["O'Brien", ["O'Brien"]],
    ["Doe's", ["Doe"]],
    ["DOE\u2019S", ["DOE", "S"]],
    ["Smith's-Jones", ["Smith's-Jones"]],
    ["Doe's- x", ["Doe"]],
    ["Anne-", ["Anne"]],
    ["Anne--Marie", ["Anne", "Marie"]],
    ["Al'sen", ["Al'sen"]],
    ["jane", []],
  ])("name words of %j", (text, words) => {
    expect(found(NAME_WORD_RE, text)).toEqual(words);
  });
});

describe("extractIdentifiers on hostile input", () => {
  test("emails match what the original pattern matched, on adversarial strings", () => {
    const old = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
    const alphabet = ["a", "B", "1", ".", "-", "@", "@", "x", " ", "<"];
    let seed = 12345;
    const rnd = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let t = 0; t < 3000; t++) {
      let text = "";
      for (let k = rnd(24); k > 0; k--) text += alphabet[rnd(alphabet.length)];
      const expected = [...text.matchAll(old)].map((m) => [m.index, m[0].toLowerCase()]);
      const got = ofKind(text, "email").map((c) => [c.start, c.norm]);
      expect(got).toEqual(expected);
    }
  });

  test("long pathological input returns quickly", () => {
    const inputs = [
      "a.".repeat(25_000),
      `${"a".repeat(50_000)}@${"b.".repeat(25_000)}`,
      "a@".repeat(25_000),
      "1 ".repeat(25_000),
      "Ab-".repeat(17_000),
      "(1)-".repeat(12_000),
      "A's-".repeat(12_000),
      "!".repeat(50_000),
    ];
    const t0 = performance.now();
    for (const text of inputs) {
      extractIdentifiers(text);
      extractNameFields([text]);
    }
    expect(performance.now() - t0).toBeLessThan(3000);
  });
});

import { describe, expect, test } from "bun:test";

import { ClipValidationError, validateClipInput } from "./clip-ingest.ts";

/**
 * What `POST /v1/clips` refuses about a clip's capture time, address and tags. Each of these was
 * accepted and stored until 2026-12-24; the capture time one broke `nimbus clip list`.
 */
describe("validateClipInput: bounds on the capture time, the address and the tags", () => {
  const good = {
    url: "https://ex.com/p",
    title: "Title",
    mode: "article",
    body: "text",
    capturedAt: 1750000000000,
  };

  /** The field a refused input names, or `"accepted"`. */
  function refusedField(input: Record<string, unknown>): string | undefined {
    try {
      validateClipInput(input);
    } catch (e) {
      if (e instanceof ClipValidationError) return e.field;
      throw e;
    }
    return "accepted";
  }

  test("a capture time before 1970, from 2100 on, or a fraction, is refused", () => {
    // 1e20 used to be stored, and `nimbus clip list` then died formatting it ("Invalid Date").
    for (const capturedAt of [
      1e20,
      -1,
      8.64e15,
      4_102_444_800_000,
      1750000000000.5,
      Number.NaN,
      "1750",
    ]) {
      expect(refusedField({ ...good, capturedAt })).toBe("capturedAt");
    }
    expect(validateClipInput({ ...good, capturedAt: 4_102_444_799_999 }).capturedAt).toBe(
      4_102_444_799_999,
    );
    expect(validateClipInput({ ...good, capturedAt: 0 }).capturedAt).toBe(0);
  });

  test("an address is a web page or a local file, never a script or data address", () => {
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,<p>x",
      "blob:https://ex.com/1",
      "not a url",
    ]) {
      expect(refusedField({ ...good, url })).toBe("url");
    }
    for (const url of [
      "https://ex.com/p",
      "http://localhost:8080/a",
      "file:///C:/notes/page.html",
    ]) {
      expect(validateClipInput({ ...good, url }).url).toBe(url);
    }
  });

  test("a canonical address is held to the same rule", () => {
    expect(refusedField({ ...good, canonicalUrl: "javascript:alert(1)" })).toBe("canonicalUrl");
    expect(validateClipInput({ ...good, canonicalUrl: "https://ex.com/q" }).canonicalUrl).toBe(
      "https://ex.com/q",
    );
    // Not a string at all: ignored, as before.
    expect(validateClipInput({ ...good, canonicalUrl: 7 }).canonicalUrl).toBeUndefined();
  });

  test("tags are bounded in number and in length", () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `t${String(i)}`);
    expect(validateClipInput({ ...good, tags: fifty }).tags).toHaveLength(50);
    expect(refusedField({ ...good, tags: [...fifty, "one-more"] })).toBe("tags");
    expect(validateClipInput({ ...good, tags: ["x".repeat(64)] }).tags).toEqual(["x".repeat(64)]);
    expect(refusedField({ ...good, tags: ["x".repeat(65)] })).toBe("tags");
    expect(refusedField({ ...good, tags: ["ok", 3] })).toBe("tags");
  });
});

import { describe, expect, test } from "bun:test";
import { looksLikeFileName, pickPdfTitle } from "./pdf-title.ts";

const u = "https://h/x/doc.pdf";

describe("looksLikeFileName", () => {
  test.each([
    ["report_final.docx", true],
    ["SCAN.PDF", true],
    ["  notes.txt  ", true],
    ["C:\\Users\\me\\draft", true],
    ["/tmp/out", true],
    ["deck.pptx", true],
    ["main.tex", true],
    ["Q3 Board Pack", false],
    ["Version 2.0", false],
    ["A study of .pdf files in the wild", false],
  ])("%p → %p", (title, expected) => {
    expect(looksLikeFileName(title)).toBe(expected);
  });
});

describe("pickPdfTitle", () => {
  test("a file-name Info.Title falls back to the request title", () => {
    expect(pickPdfTitle("report_final.docx", "Tab", u)).toBe("Tab");
  });

  test("a real Info.Title wins, trimmed", () => {
    expect(pickPdfTitle("  Q3 Board Pack ", "Tab", u)).toBe("Q3 Board Pack");
  });

  test("a blank Info.Title and a blank request title fall to the URL segment", () => {
    expect(pickPdfTitle("   ", "  ", u)).toBe("doc.pdf");
  });

  test("control characters in the request title are stripped", () => {
    expect(pickPdfTitle(undefined, " A\u0000B\u001B ", u)).toBe("AB");
  });

  test("a request title of only control characters falls to the URL segment", () => {
    expect(pickPdfTitle(undefined, "\u0000\u007F", u)).toBe("doc.pdf");
  });

  test("the request title is trimmed", () => {
    expect(pickPdfTitle(undefined, "  Tab  ", u)).toBe("Tab");
  });

  test("the last path segment is percent-decoded", () => {
    expect(pickPdfTitle(undefined, undefined, "https://h/x/Annual%20Report%202026.pdf")).toBe(
      "Annual Report 2026.pdf",
    );
  });

  test("a trailing slash does not leave an empty segment", () => {
    expect(pickPdfTitle(undefined, undefined, "https://h/papers/42/")).toBe("42");
  });

  test("a long decoded segment is cut to 300", () => {
    const t = pickPdfTitle(undefined, undefined, `https://h/${"%41".repeat(400)}`);
    expect(t).toBe("A".repeat(300));
  });

  test("a malformed escape keeps the raw segment", () => {
    expect(pickPdfTitle(undefined, undefined, "https://h/x/%E0%A4%A")).toBe("%E0%A4%A");
  });

  test("no path falls back to the hostname", () => {
    expect(pickPdfTitle(undefined, undefined, "https://h/")).toBe("h");
  });

  test("a segment that decodes to whitespace falls back to the hostname", () => {
    expect(pickPdfTitle(undefined, undefined, "https://h/%20")).toBe("h");
  });

  test("control characters decoded from the segment are stripped", () => {
    expect(pickPdfTitle(undefined, undefined, "https://h/x/a%00b%1Bc%0Bd%7F.pdf")).toBe("abcd.pdf");
  });

  test("a segment that decodes to only control characters falls back to the hostname", () => {
    expect(pickPdfTitle(undefined, undefined, "https://h/%00%1B")).toBe("h");
  });
});

// `ingestClip`'s internal `{ pdf }` argument: the gateway's own PDF facts, kept out of the
// validated payload (spec § Storage).
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LocalIndex } from "../index/local-index.ts";
import { ingestClip, isOverClipCap, validateClipInput } from "./clip-ingest.ts";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => db.close());

function row(id: string): Record<string, unknown> {
  return db.query("SELECT * FROM item WHERE id = ?").get(id) as Record<string, unknown>;
}

function meta(id: string): Record<string, unknown> {
  return JSON.parse(String(row(id)["metadata"])) as Record<string, unknown>;
}

function bodyComplete(id: string): number {
  return Number(row(id)["body_complete"]);
}

const article = {
  url: "https://ex.com/a.pdf",
  mode: "article",
  title: "T",
  body: "b",
  capturedAt: 1,
};

describe("ingestClip with internal pdf facts", () => {
  test("adds format and pages, marks truncated, and keeps the body incomplete", () => {
    const v = validateClipInput({ ...article, url: "https://ex.com/a.pdf?utm_source=x#p2" });
    const r = ingestClip(db, v, undefined, { pdf: { pages: 3, truncated: true } });
    expect(r.status).toBe("created");
    expect(meta(r.id)).toMatchObject({ format: "pdf", pages: 3, truncated: true });
    // only the over-cap rule writes sourceWordCount
    expect(meta(r.id)["sourceWordCount"]).toBeUndefined();
    expect(bodyComplete(r.id)).toBe(0);
  });

  test("an untruncated pdf clip that fits carries no truncated flag and a complete body", () => {
    const r = ingestClip(db, validateClipInput(article), undefined, {
      pdf: { pages: 2, truncated: false },
    });
    expect(meta(r.id)).toMatchObject({ format: "pdf", pages: 2 });
    expect(meta(r.id)["truncated"]).toBeUndefined();
    expect(bodyComplete(r.id)).toBe(1);
  });

  test("an over-cap pdf body is truncated with its sourceWordCount, as any clip", () => {
    const body = "word ".repeat(5_000);
    expect(isOverClipCap(body)).toBe(true);
    const r = ingestClip(db, validateClipInput({ ...article, body }), undefined, {
      pdf: { pages: 40, truncated: false },
    });
    expect(meta(r.id)).toMatchObject({ format: "pdf", truncated: true, sourceWordCount: 5_000 });
  });

  test("same identity as a page clip of the URL; the later page clip drops format and pages", () => {
    const v = validateClipInput({ ...article, url: "https://ex.com/a.pdf?utm_source=x#p2" });
    const r = ingestClip(db, v, undefined, { pdf: { pages: 3, truncated: true } });
    // A caller cannot smuggle the facts in through the payload: validateClipInput drops them.
    const page = validateClipInput({ ...article, format: "pdf", pages: 9 });
    const again = ingestClip(db, page);
    expect(again).toEqual({ id: r.id, status: "updated" });
    const m = meta(r.id);
    expect(m["format"]).toBeUndefined();
    expect(m["pages"]).toBeUndefined();
    expect(m["truncated"]).toBeUndefined();
    expect(bodyComplete(r.id)).toBe(1);
  });
});

describe("isOverClipCap", () => {
  test("is false at the web-clip cap and true one past it", () => {
    expect(isOverClipCap("x".repeat(16_384))).toBe(false);
    expect(isOverClipCap("x".repeat(16_385))).toBe(true);
  });
});

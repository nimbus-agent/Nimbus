/** What an agent sees of a ranked item, and the limit on how many. */

import { describe, expect, it } from "bun:test";
import { clampLimit, projectRankedItem, projectRankedItems } from "./adapter.ts";

describe("clampLimit", () => {
  it("defaults to 20 when undefined", () => {
    expect(clampLimit(undefined)).toBe(20);
  });
  it("caps at 50", () => {
    expect(clampLimit(1000)).toBe(50);
  });
  it("floors at 1", () => {
    expect(clampLimit(0)).toBe(1);
  });
  it("passes a valid value through, floored", () => {
    expect(clampLimit(7.9)).toBe(7);
  });
  it("defaults on non-finite", () => {
    expect(clampLimit(Number.NaN)).toBe(20);
  });
  it("floors a negative value to 1", () => {
    expect(clampLimit(-5)).toBe(1);
  });
});

describe("projectRankedItem", () => {
  it("projects the index primary key as id, and agentAuthored from meta", () => {
    const out = projectRankedItem({
      name: "Why WAL",
      service: "nimbus",
      indexedType: "capture",
      indexPrimaryKey: "nimbus:cap_1",
      rawMeta: { agentAuthored: true, captureId: "cap_1" },
    });
    expect(out).toEqual({
      id: "nimbus:cap_1",
      name: "Why WAL",
      service: "nimbus",
      type: "capture",
      meta: { agentAuthored: true },
    });
  });

  it("keeps core fields and maps indexedType -> type", () => {
    const out = projectRankedItem({
      name: "Fix login bug",
      service: "github",
      itemType: "file",
      indexedType: "pr",
      url: "https://example/pr/1",
      score: 0.91,
      modifiedAt: 1_700_000_000_000,
    });
    expect(out).toEqual({
      name: "Fix login bug",
      service: "github",
      type: "pr",
      url: "https://example/pr/1",
      score: 0.91,
      modifiedAt: 1_700_000_000_000,
    });
  });

  it("drops the raw rawMeta blob but keeps the whitelisted slice as meta (real github PR keys)", () => {
    const out = projectRankedItem({
      name: "PR",
      service: "github",
      indexedType: "pr",
      score: 0.5,
      rawMeta: {
        state: "open",
        number: 42,
        user: "alice", // github stores the PR author under `user`, not `author`
        labels: ["bug", "p1"],
        merged: false,
        draft: false,
        secret_token: "should-not-leak",
        huge_blob: "x".repeat(10_000),
      },
    });
    expect(out["meta"]).toEqual({
      state: "open",
      number: 42,
      user: "alice",
      labels: ["bug", "p1"],
      merged: false,
      draft: false,
    });
    expect(JSON.stringify(out)).not.toContain("should-not-leak");
    expect(JSON.stringify(out)).not.toContain("huge_blob");
  });

  it("truncates an over-long whitelisted string value to META_STRING_MAX (200)", () => {
    const out = projectRankedItem({
      name: "incident",
      service: "pagerduty",
      indexedType: "incident",
      score: 0.5,
      rawMeta: { status: "y".repeat(500), severity: "high" },
    });
    const meta = out["meta"] as Record<string, unknown>;
    expect(meta["status"] as string).toHaveLength(200);
    expect(meta["severity"]).toBe("high");
  });

  it("falls back to canonicalUrl when url is absent and keeps semanticSnippet", () => {
    const out = projectRankedItem({
      name: "Doc",
      service: "drive",
      indexedType: "file",
      score: 0.3,
      canonicalUrl: "https://example/canon",
      semanticSnippet: "…matched text…",
    });
    expect(out["url"]).toBe("https://example/canon");
    expect(out["semanticSnippet"]).toBe("…matched text…");
  });

  it("omits meta when no whitelisted keys are present", () => {
    const out = projectRankedItem({
      name: "x",
      service: "s",
      indexedType: "file",
      score: 1,
      rawMeta: { mime_type: "text/plain" },
    });
    expect(out["meta"]).toBeUndefined();
  });

  it("truncates over-long strings inside a whitelisted array value (labels)", () => {
    const out = projectRankedItem({
      name: "PR",
      service: "github",
      indexedType: "pr",
      score: 0.5,
      rawMeta: { labels: ["bug", "z".repeat(500)] },
    });
    const meta = out["meta"] as Record<string, unknown>;
    const labels = meta["labels"] as string[];
    expect(labels[0]).toBe("bug");
    expect(labels[1]).toHaveLength(200);
  });

  it("drops null-valued whitelisted keys but keeps false/zero", () => {
    const out = projectRankedItem({
      name: "PR",
      service: "github",
      indexedType: "pr",
      score: 0.5,
      rawMeta: { state: null, merged: false, number: 0 },
    });
    expect(out["meta"]).toEqual({ merged: false, number: 0 });
  });
});

describe("projectRankedItems", () => {
  it("maps a valid array", () => {
    expect(
      projectRankedItems([{ name: "a", service: "s", indexedType: "pr", score: 1 }]),
    ).toHaveLength(1);
  });
  it("returns [] for undefined", () => {
    expect(projectRankedItems(undefined)).toEqual([]);
  });
  it("returns [] for a non-array object", () => {
    expect(projectRankedItems({})).toEqual([]);
  });
});

describe("clampLimit — Infinity arm", () => {
  it("defaults to 20 for positive Infinity (non-finite number, not NaN)", () => {
    // Number.POSITIVE_INFINITY is a real non-finite NUMBER, hitting the isFinite=false arm
    // (NaN also hits it, but this explicitly exercises the Infinity path)
    expect(Number.isFinite(Number.POSITIVE_INFINITY)).toBe(false);
    expect(clampLimit(Number.POSITIVE_INFINITY)).toBe(20);
  });

  it("defaults to 20 for negative Infinity", () => {
    expect(clampLimit(Number.NEGATIVE_INFINITY)).toBe(20);
  });
});

describe("projectRankedItem — missing/wrong field branches", () => {
  it("returns empty object for a non-object input (null passthrough via asRecord)", () => {
    // asRecord(null) -> {} so all field checks produce undefined -> nothing set
    const out = projectRankedItem(null);
    expect(out).toEqual({});
  });

  it("returns empty object for a primitive input", () => {
    const out = projectRankedItem("just a string");
    expect(out).toEqual({});
  });

  it("falls back to itemType when indexedType is absent", () => {
    // indexedType missing -> falls to r["itemType"] branch
    const out = projectRankedItem({ name: "x", itemType: "file", score: 0.5 });
    expect(out["type"]).toBe("file");
  });

  it("omits type entirely when neither indexedType nor itemType is a string", () => {
    const out = projectRankedItem({ name: "x", score: 0.5 });
    expect(out["type"]).toBeUndefined();
  });

  it("omits url when neither url nor canonicalUrl is a string", () => {
    const out = projectRankedItem({ name: "x", score: 0.5 });
    expect(out["url"]).toBeUndefined();
  });

  it.each(["score", "modifiedAt", "semanticSnippet"])("omits %s when absent", (field) => {
    const out = projectRankedItem({ name: "x" });
    expect(out[field]).toBeUndefined();
  });

  it("omits meta when rawMeta is null", () => {
    const out = projectRankedItem({ name: "x", rawMeta: null });
    expect(out["meta"]).toBeUndefined();
  });

  it("omits meta when rawMeta is a string (not an object)", () => {
    const out = projectRankedItem({ name: "x", rawMeta: "nope" });
    expect(out["meta"]).toBeUndefined();
  });

  it("omits meta when rawMeta is a number (not an object)", () => {
    const out = projectRankedItem({ name: "x", rawMeta: 42 });
    expect(out["meta"]).toBeUndefined();
  });

  it("passes through non-string, non-array meta values unchanged (numbers, booleans)", () => {
    // clampMetaValue: neither string nor Array -> return v as-is
    const out = projectRankedItem({
      name: "x",
      rawMeta: { number: 99, merged: true, priority: 5 },
    });
    const meta = out["meta"] as Record<string, unknown>;
    expect(meta["number"]).toBe(99);
    expect(meta["merged"]).toBe(true);
    expect(meta["priority"]).toBe(5);
  });
});

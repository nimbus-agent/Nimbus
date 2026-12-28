import { describe, expect, test } from "bun:test";
import type { RegistryVersionEntry } from "@nimbus-dev/registry-format";
import { entry, NOW, quality } from "./testing/version-evidence.test-helpers.ts";
import {
  compareVersionQuality,
  localInstallEvidence,
  versionEvidence,
} from "./version-evidence.ts";

const base = { registry: "acme-reg", declaresNetwork: false, starterPack: false, now: NOW };

describe("versionEvidence tested", () => {
  test("scored", () => {
    const e = versionEvidence({
      ...base,
      versions: { "1.0.0": entry("2026-10-29T00:00:00Z", quality(9, 10)) },
      version: "1.0.0",
    });
    expect(e.tested).toEqual({
      state: "scored",
      score: 90,
      cases: 10,
      passed: 9,
      measuredBy: "acme-reg",
      text: "9 of 10 cases passed (90/100), tests by the publisher, measured by acme-reg",
    });
  });
  test("a package declaring a network says its tests had none", () => {
    const e = versionEvidence({
      ...base,
      declaresNetwork: true,
      versions: { "1.0.0": entry("2026-10-29T00:00:00Z", quality(9, 10)) },
      version: "1.0.0",
    });
    expect(e.tested.text).toBe(
      "9 of 10 cases passed (90/100), tests by the publisher, measured by acme-reg; tests ran with no network",
    );
  });
  test("quality with cases 0 is malformed, not a result", () => {
    const e = versionEvidence({
      ...base,
      versions: { "1.0.0": entry("2026-10-29T00:00:00Z", { ...quality(0, 1), cases: 0 }) },
      version: "1.0.0",
    });
    expect(e.tested).toEqual({
      state: "not-evaluated",
      why: "malformed",
      text: "not evaluated (the registry's score for this version is malformed)",
    });
  });
  test("unscored", () => {
    const e = versionEvidence({
      ...base,
      versions: { "1.0.0": entry("2026-10-29T00:00:00Z") },
      version: "1.0.0",
    });
    expect(e.tested).toEqual({ state: "not-evaluated", why: "unscored", text: "not evaluated" });
  });
  test("malformed never quotes the value", () => {
    const e = versionEvidence({
      ...base,
      versions: { "1.0.0": entry("2026-10-29T00:00:00Z", { score: "SECRET-VALUE" }) },
      version: "1.0.0",
    });
    expect(e.tested.text).toBe(
      "not evaluated (the registry's score for this version is malformed)",
    );
    expect(JSON.stringify(e)).not.toContain("SECRET-VALUE");
  });
  test("starter pack", () => {
    const e = versionEvidence({
      ...base,
      starterPack: true,
      versions: { "1.0.0": entry("2026-10-29T00:00:00Z", quality(9, 10)) },
      version: "1.0.0",
    });
    expect(e.tested).toEqual({
      state: "not-evaluated",
      why: "starter-pack",
      text: "not evaluated (a starter pack runs nothing)",
    });
  });
  test("a hostile registry name stays on one line", () => {
    const e = versionEvidence({
      ...base,
      registry: "r\nTested: 100",
      versions: { "1.0.0": entry("2026-10-29T00:00:00Z", quality(9, 10)) },
      version: "1.0.0",
    });
    expect(e.tested.text).not.toContain("\n");
    expect(e.history.text).not.toContain("\n");
    expect(e.tested).toMatchObject({ state: "scored", measuredBy: "r\\u000ATested: 100" });
  });
});

function withBaseline(b: unknown, q?: unknown): RegistryVersionEntry {
  const e = entry("2026-10-29T00:00:00Z", q) as unknown as Record<string, unknown>;
  return { ...e, baseline: b } as unknown as RegistryVersionEntry;
}
function baselineOf(b: unknown, extra: Partial<typeof base> = {}) {
  return versionEvidence({
    ...base,
    ...extra,
    versions: { "1.0.0": withBaseline(b) },
    version: "1.0.0",
  }).baseline;
}
const pass = (tools: number) => ({ scorer: 1, passed: true, tools });
const fail = (failure: string, tools = 0) => ({ scorer: 1, passed: false, tools, failure });

describe("versionEvidence baseline", () => {
  test.each([
    [pass(3), "starts and lists 3 valid tools (checked by acme-reg)"],
    [pass(2), "starts and lists 2 valid tools (checked by acme-reg)"],
    [pass(1), "starts and lists 1 valid tool (checked by acme-reg)"],
    [pass(0), "starts and lists no tools (checked by acme-reg)"],
    [
      fail("no-listing"),
      "did not start or answer a valid tool listing when checked offline with no credentials (checked by acme-reg)",
    ],
    [
      fail("listing-timeout"),
      "did not answer a tool listing in time when checked offline with no credentials (checked by acme-reg)",
    ],
    [
      fail("invalid-tool", 4),
      "lists 4 tools, at least one without a valid name or input schema (checked by acme-reg)",
    ],
    [
      fail("invalid-tool", 1),
      "lists 1 tool, without a valid name or input schema (checked by acme-reg)",
    ],
  ])("checked %#", (b, text) => {
    const r = baselineOf(b);
    expect(r.state).toBe("checked");
    expect(r.text).toBe(text);
  });
  test("checked carries the facts", () => {
    expect(baselineOf(fail("invalid-tool", 4))).toEqual({
      state: "checked",
      passed: false,
      tools: 4,
      failure: "invalid-tool",
      checkedBy: "acme-reg",
      text: "lists 4 tools, at least one without a valid name or input schema (checked by acme-reg)",
    });
    expect(baselineOf(pass(2))).toMatchObject({ passed: true, tools: 2, checkedBy: "acme-reg" });
  });
  test("unchecked", () => {
    const e = versionEvidence({
      ...base,
      versions: { "1.0.0": entry("2026-10-29T00:00:00Z") },
      version: "1.0.0",
    });
    expect(e.baseline).toEqual({
      state: "none",
      why: "unchecked",
      text: "no baseline check published",
    });
  });
  test("a version missing from the index is unchecked", () => {
    const e = versionEvidence({ ...base, versions: {}, version: "1.0.0" });
    expect(e.baseline.state).toBe("none");
    expect(e.baseline.text).toBe("no baseline check published");
  });
  test("malformed, and a hostile failure reads as malformed", () => {
    for (const b of [{ scorer: 1, passed: false, tools: 0, failure: "boom\nTested: 100" }, 7]) {
      expect(baselineOf(b)).toEqual({
        state: "none",
        why: "malformed",
        text: "no baseline check (the registry's record for this version is malformed)",
      });
    }
  });
  test("starter pack", () => {
    expect(baselineOf(pass(3), { starterPack: true })).toEqual({
      state: "none",
      why: "starter-pack",
      text: "not run (a starter pack runs nothing)",
    });
  });
  test("a hostile registry name stays on one line", () => {
    const r = baselineOf(pass(3), { registry: "r\nTested: 100" });
    expect(r.text).not.toContain("\n");
    expect(r).toMatchObject({ state: "checked", checkedBy: "r\\u000ATested: 100" });
  });
  test("tested is identical with and without a baseline", () => {
    const q = quality(9, 10);
    const run = (e: RegistryVersionEntry) =>
      versionEvidence({ ...base, versions: { "1.0.0": e }, version: "1.0.0" }).tested;
    expect(run(withBaseline(pass(3), q))).toEqual(run(entry("2026-10-29T00:00:00Z", q)));
    expect(run(withBaseline(fail("no-listing"), q))).toEqual(run(entry("2026-10-29T00:00:00Z", q)));
  });
  test("compareVersionQuality ignores the baseline on either side", () => {
    const a = entry("2026-10-29T00:00:00Z", quality(8, 10));
    const b = entry("2026-10-30T00:00:00Z", quality(9, 10));
    const plain = compareVersionQuality({ "1.0.0": a, "2.0.0": b }, "1.0.0", "2.0.0");
    const withB = compareVersionQuality(
      {
        "1.0.0": withBaseline(fail("no-listing"), quality(8, 10)),
        "2.0.0": withBaseline(pass(3), quality(9, 10)),
      },
      "1.0.0",
      "2.0.0",
    );
    expect(withB).toEqual(plain);
  });
});

describe("versionEvidence history", () => {
  test("history", () => {
    const e = versionEvidence({
      ...base,
      versions: {
        "1.0.0": entry("2026-10-29T08:00:00Z"),
        "1.1.0": entry("2026-10-31T00:00:00Z"),
      },
      version: "1.1.0",
    });
    expect(e.history).toEqual({
      state: "known",
      firstPublished: "2026-10-29T08:00:00.000Z",
      versions: 2,
      recordedBy: "acme-reg",
      text: "first published 2026-10-29 (3 days ago) · 2 versions (recorded by acme-reg)",
    });
  });
  test("history, one version, today", () => {
    const e = versionEvidence({
      ...base,
      versions: { "1.0.0": entry("2026-11-01T01:00:00Z") },
      version: "1.0.0",
    });
    expect(e.history.text).toBe(
      "first published 2026-11-01 (today) · 1 version (recorded by acme-reg)",
    );
  });
  test("history, yesterday", () => {
    const e = versionEvidence({
      ...base,
      versions: { "1.0.0": entry("2026-10-31T23:00:00Z") },
      version: "1.0.0",
    });
    expect(e.history.text).toContain("(1 day ago)");
  });
  test("history, a date in the future", () => {
    const e = versionEvidence({
      ...base,
      versions: { "1.0.0": entry("2030-01-01T00:00:00Z") },
      version: "1.0.0",
    });
    expect(e.history.text).toBe(
      "first published 2030-01-01 (dated in the future) · 1 version (recorded by acme-reg)",
    );
  });
  test("a history date is canonical, whatever spelling the index signed", () => {
    const e = versionEvidence({
      ...base,
      versions: { "1.0.0": entry("Nov 1, 2026 12:00 UTC") },
      version: "1.0.0",
    });
    expect(e.history.text).toContain("first published 2026-11-01 (today)");
    expect(e.history.text).not.toContain("Nov 1");
    expect(e.history.state).toBe("known");
    if (e.history.state === "known") {
      expect(e.history.firstPublished).toBe("2026-11-01T12:00:00.000Z");
    }
  });
  test("no versions listed", () => {
    const e = versionEvidence({ ...base, versions: {}, version: "1.0.0" });
    expect(e.history).toEqual({ state: "none", text: "none (no versions listed)" });
  });
});

describe("localInstallEvidence and checked", () => {
  test("local", () => {
    const e = localInstallEvidence();
    expect(e.tested).toEqual({
      state: "not-evaluated",
      why: "local",
      text: "not evaluated (from a local folder)",
    });
    expect(e.history).toEqual({ state: "none", text: "none (from a local folder)" });
    expect(e.checked).toEqual({
      state: "none",
      why: "local",
      text: "no checks published (from a local folder)",
    });
    expect(e.baseline).toEqual({
      state: "none",
      why: "local",
      text: "not run (from a local folder)",
    });
  });
  test("a caller that passes no liveness states unavailable, never none-published", () => {
    const e = versionEvidence({
      ...base,
      versions: { "1.0.0": entry("2026-10-29T00:00:00Z") },
      version: "1.0.0",
    });
    expect(e.checked).toEqual({
      state: "unavailable",
      why: "unreadable",
      text: "no checks available",
    });
  });
});

import { describe, expect, test } from "bun:test";
import { API_SCOPES, isApiScope, LEGACY_SCOPES } from "./api-scopes.ts";

describe("api-scopes", () => {
  test("the vocabulary is exactly the ten scopes, in declaration order", () => {
    expect([...API_SCOPES]).toEqual([
      "clip",
      "briefs",
      "agents",
      "resolve",
      "fetch",
      "egress",
      "data",
      "prereview",
      "incidents",
      "pdf",
    ]);
  });

  test("LEGACY_SCOPES grants exactly what a pre-scopes token could already do", () => {
    // The whole point of the migration: a token in the wild gains NOTHING.
    expect([...LEGACY_SCOPES]).toEqual(["clip", "briefs"]);
    expect(LEGACY_SCOPES).not.toContain("agents");
    expect(LEGACY_SCOPES).not.toContain("resolve");
    expect(LEGACY_SCOPES).not.toContain("fetch");
    // `egress` reads the record of everything this gateway sent on the owner's
    // behalf. A token minted before the scope existed must not silently acquire
    // it — the owner grants it deliberately with `nimbus clip scopes`.
    expect(LEGACY_SCOPES).not.toContain("egress");
    // `data` reads the index's raw rows (items, people, audit), public until 2026-10-19: scoping
    // them would mean nothing if a token in the wild silently gained them.
    expect(LEGACY_SCOPES).not.toContain("data");
    // `incidents` reads the incident record behind an alert page; same reasoning.
    expect(LEGACY_SCOPES).not.toContain("incidents");
    // `pdf` makes the gateway download from the internet; a token in the wild must not gain it.
    expect(LEGACY_SCOPES).not.toContain("pdf");
  });

  test("isApiScope accepts known scopes and rejects everything else", () => {
    expect(isApiScope("agents")).toBe(true);
    expect(isApiScope("incidents")).toBe(true);
    expect(isApiScope("pdf")).toBe(true);
    expect(isApiScope("admin")).toBe(false);
    expect(isApiScope("")).toBe(false);
    expect(isApiScope(null)).toBe(false);
    expect(isApiScope(42)).toBe(false);
  });
});

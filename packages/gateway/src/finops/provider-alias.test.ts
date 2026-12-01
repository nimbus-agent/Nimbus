import { describe, expect, test } from "bun:test";
import { canonicalProvider, knownProvider } from "./provider-alias.ts";

describe("canonicalProvider (Phase 8 S5a-4)", () => {
  test("vendor display names map to the three cloud slugs", () => {
    expect(canonicalProvider("Amazon Web Services")).toBe("aws");
    expect(canonicalProvider("AWS")).toBe("aws");
    expect(canonicalProvider("  amazon  ")).toBe("aws");
    expect(canonicalProvider("Microsoft Azure")).toBe("azure");
    expect(canonicalProvider("Google Cloud")).toBe("gcp");
    expect(canonicalProvider("GCP")).toBe("gcp");
    expect(canonicalProvider("Google Cloud Platform")).toBe("gcp");
  });

  test("another name becomes its slug; an empty or symbol-only name is null", () => {
    expect(canonicalProvider("Oracle Cloud")).toBe("oracle-cloud");
    expect(canonicalProvider("")).toBeNull();
    expect(canonicalProvider("   ")).toBeNull();
    expect(canonicalProvider("***")).toBeNull();
  });

  test("a prototype name never resolves through Object.prototype", () => {
    expect(canonicalProvider("constructor")).toBe("constructor");
    expect(canonicalProvider("__proto__")).toBe("proto");
    expect(knownProvider("constructor")).toBeUndefined();
    expect(knownProvider("toString")).toBeUndefined();
  });

  test("knownProvider answers only the alias table", () => {
    expect(knownProvider("Amazon Web Services")).toBe("aws");
    expect(knownProvider("Oracle")).toBeUndefined();
  });
});

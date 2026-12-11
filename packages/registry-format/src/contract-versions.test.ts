import { describe, expect, test } from "bun:test";
import { parseContractVersions } from "./contract-versions.ts";

describe("parseContractVersions", () => {
  test("absent is undefined", () => {
    expect(parseContractVersions(undefined)).toBeUndefined();
  });

  test.each([[["1"]], [["2", "1"]], [["1", "2", "10"]]])("accepts %j, order kept", (v) => {
    expect(parseContractVersions(v)).toEqual(v);
  });

  test.each([
    [[]],
    ["1"],
    [{}],
    [null],
    [[1]],
    [["0"]],
    [["01"]],
    [["1.0"]],
    [[""]],
    [["\u0661"]], // Arabic-Indic digit one: \d would match it under /u, [0-9] does not
    [["1", "1"]],
  ])("rejects %j", (v) => {
    expect(() => parseContractVersions(v)).toThrow(/^extension manifest contractVersions /);
  });

  // Transcribed from nimbus-sdk docs/spec/conformance/v1/manifest/*contract-versions*.json
  // (the field's value in each case; the rest of those manifests is a minimal valid one).
  const conformance: readonly (readonly [string, unknown, "valid" | "invalid"])[] = [
    ["valid-contract-versions", ["1", "2"], "valid"],
    ["invalid-contract-versions-duplicate", ["1", "1"], "invalid"],
    ["invalid-contract-versions-empty", [], "invalid"],
    ["invalid-contract-versions-entry", ["1", "01"], "invalid"],
    ["invalid-contract-versions-not-array", "1", "invalid"],
  ];
  test.each(conformance)("SDK conformance case %s", (_name, value, outcome) => {
    if (outcome === "valid") expect(parseContractVersions(value)).toEqual(value as string[]);
    else expect(() => parseContractVersions(value)).toThrow();
  });
});

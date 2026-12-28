import { describe, expect, test } from "bun:test";
import { findUndeclaredHosts, undeclaredIn } from "./check-connector-hosts/declared-hosts.ts";
import { parseGapsFile } from "./check-connector-hosts/gaps-file.ts";

describe("undeclaredIn", () => {
  test("wants an exact entry for a URL host, and a name match for a bare literal", () => {
    const declared = new Set(["a.test:443", "b.test"]);
    expect(undeclaredIn(["a.test", "b.test"], [], declared)).toEqual(["a.test"]);
    expect(undeclaredIn([], ["a.test", "c.test", "b.test:1", "a.test:443"], declared)).toEqual([
      "b.test:1",
      "c.test",
    ]);
  });

  test("compares declared entries without case", () => {
    expect(findUndeclaredHosts('fetch("https://api.example.com/x")', ["API.example.com"])).toEqual(
      [],
    );
    expect(findUndeclaredHosts('fetch("https://api.example.com/x")', [])).toEqual([
      "api.example.com",
    ]);
  });
});

const EMPTY = {
  manifestsWithoutConnector: {},
  connectorsWithoutManifest: {},
  literalGaps: [],
  knownUnreachable: [],
  handRead: {},
};

const GAP = { connector: "c", host: "h", kind: "not called", reason: "r" };

describe("parseGapsFile", () => {
  test("reads every section", () => {
    const parsed = parseGapsFile(
      JSON.stringify({
        manifestsWithoutConnector: { m: "why" },
        connectorsWithoutManifest: { c: { reason: "r", network: ["h"] } },
        literalGaps: [GAP, { ...GAP, kind: "declared at spawn", file: "f.ts" }],
        knownUnreachable: [{ connector: "c", hosts: "any", kind: "redirect only", reason: "r" }],
        handRead: {
          c: { reaches: "a", decision: "b", covers: { env: [], cli: [], dynamicUrls: [] } },
        },
      }),
    );
    expect(parsed.literalGaps[1]?.file).toBe("f.ts");
    expect(parsed.handRead["c"]?.covers.env).toEqual([]);
  });

  test.each([
    ["a root that is not an object", [], "the root must be an object"],
    ["a missing object", { ...EMPTY, handRead: [] }, "handRead must be an object"],
    ["a missing list", { ...EMPTY, literalGaps: {} }, "literalGaps must be an array"],
    ["a gap that is not an object", { ...EMPTY, literalGaps: [1] }, "literalGaps[0] must be"],
    ["an unknown kind", { ...EMPTY, literalGaps: [{ ...GAP, kind: "x" }] }, "kind must be one of"],
    ["blank text", { ...EMPTY, literalGaps: [{ ...GAP, host: " " }] }, "host must be non-empty"],
    ["an unreachable entry", { ...EMPTY, knownUnreachable: [null] }, "knownUnreachable[0]"],
    [
      "a connector entry",
      { ...EMPTY, connectorsWithoutManifest: { c: 1 } },
      "connectorsWithoutManifest.c must be",
    ],
    [
      "a network that is not a list",
      { ...EMPTY, connectorsWithoutManifest: { c: {} } },
      "network must be an array",
    ],
    ["a hand reading", { ...EMPTY, handRead: { c: 1 } }, "handRead.c must be an object"],
    [
      "missing covers",
      { ...EMPTY, handRead: { c: { reaches: "a", decision: "b" } } },
      "covers must be an object",
    ],
    [
      "a signal list",
      { ...EMPTY, handRead: { c: { reaches: "a", decision: "b", covers: {} } } },
      "covers.env must be an array",
    ],
  ])("refuses %s", (_name, value, message) => {
    expect(() => parseGapsFile(JSON.stringify(value))).toThrow(message);
  });
});

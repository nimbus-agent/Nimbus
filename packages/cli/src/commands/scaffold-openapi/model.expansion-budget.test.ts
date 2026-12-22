import { describe, expect, test } from "bun:test";
import { OpenApiModelError } from "./model.ts";
import { build, type Doc, doc, errorOf, SERVICE_ID } from "./testing/model.test-helpers.ts";

describe("fix round 1", () => {
  test("the bomb shape (60 parameters of a 10^4-leaf schema) is refused by the shared budget", () => {
    const s: Doc = {};
    for (let i = 0; i < 4; i++) {
      s[`L${i}`] = { anyOf: Array.from({ length: 10 }, () => ({ $ref: `#/s/L${i + 1}` })) };
    }
    s["L4"] = { type: "string" };
    const parameters = Array.from({ length: 60 }, (_, i) => ({
      name: `p${i}`,
      in: "query",
      schema: { $ref: "#/s/L0" },
    }));
    const e = errorOf(() => build(doc({ parameters }, { s })));
    expect(e).toBeInstanceOf(OpenApiModelError);
    expect(e.message).toBe("the document expands to more than 1,000,000 schema nodes");
  });

  test("a long string referenced many times is refused by the shared budget (strings count)", () => {
    // The reviewer's shape, scaled: 1.28 M characters (20,000 nodes) referenced 60 times.
    const s: Doc = { Big: { type: "string", description: "x".repeat(64 * 20_000) } };
    const properties = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`p${i}`, { $ref: "#/s/Big" }]),
    );
    const requestBody = { content: { "application/json": { schema: { properties } } } };
    const e = errorOf(() => build(doc({ requestBody }, { s })));
    expect(e).toBeInstanceOf(OpenApiModelError);
    expect(e.message).toBe("the document expands to more than 1,000,000 schema nodes");
  });

  test("operations each under the old per-call budget are refused once their total passes the cap", () => {
    const s: Doc = {};
    for (let i = 0; i < 3; i++) {
      s[`L${i}`] = { anyOf: Array.from({ length: 10 }, () => ({ $ref: `#/s/L${i + 1}` })) };
    }
    s["L3"] = { type: "string" };
    const paths: Doc = {};
    // One parameter of 2,334 nodes per operation (under the old 100,000 per call): × 200 ≈ 467,000, × 500 ≈ 1.17M.
    const op = (i: number): Doc => ({
      get: {
        operationId: `o${i}`,
        parameters: [{ name: "q", in: "query", schema: { $ref: "#/s/L0" } }],
      },
    });
    for (let i = 0; i < 200; i++) paths[`/o${i}`] = op(i);
    expect(build(doc({}, { s, paths })).operations).toHaveLength(200);
    for (let i = 200; i < 500; i++) paths[`/o${i}`] = op(i);
    expect(
      errorOf(() => build(doc({}, { s, paths }), { serviceId: SERVICE_ID, maxOperations: 500 }))
        .message,
    ).toBe("the document expands to more than 1,000,000 schema nodes");
  });

  test("cut warnings stop at 100, then one summary line", () => {
    const parameters = Array.from({ length: 105 }, (_, i) => ({
      name: `p${i}`,
      in: "query",
      schema: { $ref: "#/c" },
    }));
    const m = build(doc({ parameters }, { c: { $ref: "#/c" } }));
    expect(m.warnings).toHaveLength(101);
    expect(m.warnings[0]).toBe(
      "GET /things: $ref #/c nests more than 8 deep (a cycle?); cut to {}",
    );
    expect(m.warnings[100]).toBe("\u2026 and 5 more cut references");
  });
});

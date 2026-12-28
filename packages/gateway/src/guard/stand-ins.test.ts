import { describe, expect, test } from "bun:test";

import { formatStandIn, type StandInKind } from "./stand-in-format.ts";
import { containsStandIn, STAND_IN_REFUSAL } from "./stand-ins.ts";

describe("containsStandIn", () => {
  test("a stand-in inside a nested string is found", () => {
    expect(containsStandIn({ body: "hi <customer-email-2>" })).toBe(true);
    expect(containsStandIn({ input: { to: ["a@b.c", "<customer-phone-10>"] } })).toBe(true);
    expect(containsStandIn([[["x", { deep: "<customer-name-1> said" }]]])).toBe(true);
    expect(containsStandIn("<customer-name-3>")).toBe(true);
  });

  test("a near miss is not a stand-in", () => {
    expect(containsStandIn("<customer-x-1>")).toBe(false);
    expect(containsStandIn("<customer-email->")).toBe(false);
    expect(containsStandIn("<customer-email-a>")).toBe(false);
    expect(containsStandIn("customer-email-1")).toBe(false);
    expect(containsStandIn({ body: "jane@cust.com", n: 5, ok: true, none: null })).toBe(false);
    expect(containsStandIn(undefined)).toBe(false);
    expect(containsStandIn(42)).toBe(false);
  });

  test("an object key holding a stand-in counts (the masker masks keys too)", () => {
    expect(containsStandIn({ map: { "<customer-email-1>": "x" } })).toBe(true);
  });

  test("every form the masker writes is found (round trip with formatStandIn)", () => {
    const kinds: StandInKind[] = ["email", "phone", "name"];
    for (const kind of kinds) {
      expect(containsStandIn({ text: `see ${formatStandIn(kind, 7)} now` })).toBe(true);
    }
  });

  test("cyclic and shared references terminate", () => {
    const shared = { note: "plain" };
    const cyclic: Record<string, unknown> = { a: shared, b: shared };
    cyclic["self"] = cyclic;
    expect(containsStandIn(cyclic)).toBe(false);
    cyclic["late"] = "<customer-email-1>";
    expect(containsStandIn(cyclic)).toBe(true);
  });

  test("a very large clean array is walked, not refused (a spread of 1M arguments throws in Bun)", () => {
    const big = Array.from({ length: 1_000_000 }, (_, i) => `row ${i}`);
    expect(containsStandIn({ rows: big })).toBe(false);
    big.push("<customer-email-1>");
    expect(containsStandIn({ rows: big })).toBe(true);
  });

  test("a value that cannot be walked reads as containing one (fail closed)", () => {
    const input: Record<string, unknown> = { a: "x" };
    Object.defineProperty(input, "b", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    expect(containsStandIn({ input })).toBe(true);
  });

  test("the refusal text is the spec's", () => {
    expect(STAND_IN_REFUSAL).toBe(
      "contains a hidden customer value; ask the owner to run `nimbus guard reveal <item-id>`, then read the record again",
    );
  });
});

import { expect, test } from "bun:test";
import { firstToPush, whyOf } from "./push-order.ts";

const p = (kind: string, ranBefore?: true) => ({
  kind,
  evidence: ranBefore === true ? { ranBefore } : null,
});

test("what a push carries: run here before, then a rollback, a repeat, acknowledge, close", () => {
  const order = [
    p("rollback_deploy", true),
    p("rollback_deploy"),
    p("repeat_last"),
    p("acknowledge"),
    p("close"),
    p("something_new"),
  ];
  for (let i = 0; i < order.length; i += 1) {
    expect(firstToPush(order.slice(i).reverse())).toBe(order[i]);
  }
  expect(firstToPush([])).toBeUndefined();
});

test("why: the reasons and that it ran here before, and nothing for what is not known", () => {
  const evidence = {
    rule: "x",
    items: [],
    blast: { service: null, environment: null, dependents: [], dependentsTruncated: false },
    confidence: null,
    dryRun: "",
    target: "",
  };
  expect(whyOf(null)).toEqual({});
  expect(whyOf(evidence)).toEqual({});
  expect(whyOf({ ...evidence, reasons: ["r"], ranBefore: true })).toEqual({
    reasons: ["r"],
    ranBefore: true,
  });
});

test("of two alike, the first in the list", () => {
  const [a, b] = [p("acknowledge"), p("acknowledge")];
  expect(firstToPush([a, b])).toBe(a);
});

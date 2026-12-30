import { expect, test } from "bun:test";
import { firstToPush } from "./push-order.ts";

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

test("of two alike, the first in the list", () => {
  const [a, b] = [p("acknowledge"), p("acknowledge")];
  expect(firstToPush([a, b])).toBe(a);
});

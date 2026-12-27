import { describe, expect, test } from "bun:test";

import { planFromIntent } from "./planner.ts";
import type { ClassifiedIntent, IntentClass } from "./router.ts";

function classified(intent: IntentClass, confidence: number): ClassifiedIntent {
  return { intent, entities: { source: "/a", destination: "/b" }, requiresHITL: false, confidence };
}

describe("planFromIntent", () => {
  test("low confidence yields a clarification that offers no move", () => {
    const p = planFromIntent(classified("file_search", 0.2));
    expect(p.text).toContain("not sure what you meant");
    expect(p.text).not.toContain("move");
  });

  test("a move or rename is refused in words, with no action", () => {
    expect(planFromIntent(classified("file_organize", 1))).toEqual({
      kind: "reply",
      text: "Nimbus does not move or rename files.",
    });
  });

  test("a file search that reaches the planner gets a plain reply, never an action", () => {
    const p = planFromIntent(classified("file_search", 0.9));
    expect(p.kind).toBe("reply");
    expect(p).toEqual(planFromIntent(classified("unknown", 0.9)));
    expect(p.text).not.toContain("move");
  });
});

import { describe, expect, test } from "bun:test";
import type { ClassifiedIntent } from "../router.ts";
import { offeredIntent } from "./classify.ts";

const intent = (name: ClassifiedIntent["intent"]): ClassifiedIntent => ({
  intent: name,
  entities: { term: "notes" },
  requiresHITL: false,
  confidence: 0.9,
});

describe("offeredIntent", () => {
  test("a file question keeps its intent only on a turn that is offered the search", () => {
    const asked = intent("file_search");
    expect(offeredIntent(asked, true)).toBe(asked);
    for (const offer of [false, undefined]) {
      expect(offeredIntent(asked, offer)).toEqual({ ...asked, intent: "unknown" });
    }
  });

  test("every other intent is left as it is", () => {
    const asked = intent("unknown");
    expect(offeredIntent(asked, false)).toBe(asked);
  });
});

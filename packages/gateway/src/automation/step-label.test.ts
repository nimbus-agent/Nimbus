import { expect, test } from "bun:test";
import { stepLabelOf } from "./step-label.ts";

test("a step without a label is named by its number from 1", () => {
  expect(stepLabelOf({ kind: "run", run: "x", label: "Build" }, 0)).toBe("Build");
  expect(stepLabelOf({ kind: "run", run: "x" }, 0)).toBe("step-1");
});

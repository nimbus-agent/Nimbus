import { describe, expect, test } from "bun:test";

import before from "./__fixtures__/rows-before.json" with { type: "json" };
import { captureRows } from "./rows-capture.test-helpers.ts";

/** `rows-before.json` was written by the mappers as they were before the shared writer. */
describe("Jira and Linear rows are unchanged by the shared writer", () => {
  test("jira", () => {
    expect(captureRows().jira).toEqual(before.jira as never);
  });

  test("linear", () => {
    expect(captureRows().linear).toEqual(before.linear as never);
  });
});

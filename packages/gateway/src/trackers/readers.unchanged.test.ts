import { describe, expect, test } from "bun:test";

import before from "./__fixtures__/readers-before.json" with { type: "json" };
import { captureReaders } from "./readers-capture.test-helpers.ts";

/** `readers-before.json` was written by the readers when each still named the trackers itself. */
describe("every reader's output is unchanged by the shared tracker list", () => {
  test("over a seeded index", async () => {
    const now = (await captureReaders()) as Record<string, Record<string, unknown>>;
    const then = before as unknown as Record<string, Record<string, unknown>>;
    for (const group of Object.keys(then)) {
      for (const name of Object.keys(then[group] ?? {})) {
        expect([name, now[group]?.[name]]).toEqual([name, then[group]?.[name]]);
      }
    }
    expect(now).toEqual(then);
  });
});

import { describe, expect, test } from "bun:test";

import { INCIDENT_USAGE } from "./incident-format.ts";
import { UPDATE_USAGE } from "./incident-update.ts";

describe("incident usage text", () => {
  test("every --flag in the update usage appears on the umbrella usage's update line", () => {
    const updateLine = INCIDENT_USAGE.split("\n").find((l) => l.includes("nimbus incident update"));
    expect(updateLine).toBeDefined();
    const flags = new Set(UPDATE_USAGE.match(/--[a-z][a-z-]*/g) ?? []);
    expect(flags.size).toBeGreaterThan(5);
    for (const flag of flags) {
      expect(updateLine, flag).toContain(flag);
    }
  });
});

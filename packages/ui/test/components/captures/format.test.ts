import { describe, expect, it } from "vitest";
import { formatTimeLeft, terminalCommands } from "../../../src/components/captures/format";

describe("formatTimeLeft", () => {
  it.each([
    [0, "expiry due"],
    [1_000, "expires in 1 min"],
    [5 * 60_000, "expires in 5 min"],
    [2 * 3_600_000, "expires in 2 h"],
    [3 * 86_400_000, "expires in 3 d"],
  ])("%i ms left reads as %s", (left, text) => {
    expect(formatTimeLeft(left, 0)).toBe(text);
  });
});

describe("terminalCommands", () => {
  it("offers only the verbs a capture's kind and state allow", () => {
    const of = (kind: "action" | "note", state: string) =>
      terminalCommands({ id: "c1", kind, state } as Parameters<typeof terminalCommands>[0]);
    expect(of("action", "proposed")).toEqual([
      "nimbus approvals c1",
      "nimbus approvals c1 --decline",
    ]);
    expect(of("note", "proposed")).toEqual([
      "nimbus captures accept c1",
      "nimbus captures reject c1",
    ]);
    expect(of("note", "live")).toEqual(["nimbus captures revoke c1"]);
    expect(of("note", "accepted")).toEqual(["nimbus captures revoke c1"]);
    expect(of("action", "failed")).toEqual(["nimbus captures purge c1"]);
    expect(of("note", "rejected")).toEqual([]);
  });
});

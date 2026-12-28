import { describe, expect, it } from "vitest";
import {
  formatTimeLeft,
  terminalCommands,
  whereToAct,
} from "../../../src/components/captures/format";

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

describe("whereToAct", () => {
  const at = (kind: string, state: string) =>
    whereToAct({ id: "c1", kind, state } as Parameters<typeof whereToAct>[0]);

  it("names the Approvals page only for an action that still waits", () => {
    expect(at("action", "proposed")).toContain("Approvals page");
    for (const state of ["executing", "executed", "failed", "rejected", "expired"]) {
      expect(at("action", state) ?? "").not.toContain("Approvals page");
    }
  });

  it("says something exactly where there is a command to type", () => {
    for (const kind of ["action", "note", "decision"]) {
      for (const state of ["proposed", "live", "accepted", "executing", "executed", "revoked"]) {
        const capture = { id: "c1", kind, state } as Parameters<typeof whereToAct>[0];
        expect(whereToAct(capture) !== null).toBe(terminalCommands(capture).length > 0);
      }
    }
  });

  it("a finished action can only be purged, a live capture only revoked", () => {
    expect(at("action", "executed")).toBe("Purging happens in a terminal.");
    expect(at("note", "live")).toBe("Revoking happens in a terminal.");
  });
});

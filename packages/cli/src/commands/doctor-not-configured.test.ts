import { describe, expect, it } from "bun:test";
import { healthStateMark, worstHealthSeverity } from "./doctor-core.ts";

describe("doctor — a connector nobody configured", () => {
  it("is a [warn] row and never fails the run (exit 0), unlike error / unauthenticated", () => {
    expect(worstHealthSeverity([{ state: "not_configured" }, { state: "healthy" }])).toBe("ok");
    expect(healthStateMark("not_configured")).toBe("[warn]");
    expect(worstHealthSeverity([{ state: "not_configured" }, { state: "error" }])).toBe("fail");
  });
});

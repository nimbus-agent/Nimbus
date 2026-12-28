import { describe, expect, it } from "bun:test";
import { captureOutput } from "../../test/helpers/cli-output.ts";
import { doctorPrintHealthFromSnapshot } from "./doctor-core/connector-health.ts";
import { healthStateMark, worstHealthSeverity } from "./doctor-core.ts";

describe("doctor — a connector nobody configured", () => {
  it("is a [warn] row and never fails the run (exit 0), unlike error / unauthenticated", () => {
    expect(worstHealthSeverity([{ state: "not_configured" }, { state: "healthy" }])).toBe("ok");
    expect(healthStateMark("not_configured")).toBe("[warn]");
    expect(worstHealthSeverity([{ state: "not_configured" }, { state: "error" }])).toBe("fail");
  });

  it("is counted in one line, not listed", () => {
    const out = captureOutput();
    try {
      const connectorHealth = [
        { connectorId: "github", state: "healthy" },
        { connectorId: "slack", state: "not_configured" },
        { connectorId: "jira", state: "not_configured" },
      ];
      expect(doctorPrintHealthFromSnapshot({ connectorHealth })).toBe(0);
      expect(out.stdout).toContain("[ok] github: healthy");
      expect(out.stdout).not.toContain("slack");
      expect(out.stdout).toContain("2 not set up (see them with: nimbus connector list)");
      out.reset();
      doctorPrintHealthFromSnapshot({ connectorHealth: connectorHealth.slice(0, 1) });
      expect(out.stdout).not.toContain("not set up");
    } finally {
      out.restore();
    }
  });
});

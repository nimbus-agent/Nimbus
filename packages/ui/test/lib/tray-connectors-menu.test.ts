import { describe, expect, it } from "vitest";
import type { ConnectorStatus } from "../../src/ipc/types";
import { TRAY_CONNECTORS_MAX, trayConnectorsMenu } from "../../src/lib/tray-connectors-menu";

// 2026-12-12 Windows smoke pass: the tray's Connectors submenu listed all ~120 known connectors,
// nearly all `not_configured`.
describe("trayConnectorsMenu", () => {
  it("lists only connectors the owner set up and left enabled", () => {
    const rows: ConnectorStatus[] = [
      { name: "airflow", health: "not_configured" },
      { name: "github", health: "healthy" },
      { name: "blame", health: "healthy", enabled: false },
    ];
    expect(trayConnectorsMenu(rows)).toEqual([{ name: "github", health: "healthy" }]);
  });

  it("puts connectors needing attention first, then degraded, then by name", () => {
    const rows: ConnectorStatus[] = [
      { name: "slack", health: "healthy" },
      { name: "drive", health: "rate_limited" },
      { name: "gmail", health: "unauthenticated" },
      { name: "aws", health: "healthy" },
      { name: "jira", health: "error" },
    ];
    expect(trayConnectorsMenu(rows).map((c) => c.name)).toEqual([
      "gmail",
      "jira",
      "drive",
      "aws",
      "slack",
    ]);
  });

  it(`lists at most ${TRAY_CONNECTORS_MAX}, keeping the ones needing attention`, () => {
    const rows: ConnectorStatus[] = Array.from({ length: 40 }, (_, i) => ({
      name: `svc${String(i).padStart(2, "0")}`,
      health: "healthy" as const,
    }));
    rows.push({ name: "zz-broken", health: "error" });
    const menu = trayConnectorsMenu(rows);
    expect(menu).toHaveLength(TRAY_CONNECTORS_MAX);
    expect(menu[0]?.name).toBe("zz-broken");
  });

  it("does not reorder the caller's array", () => {
    const rows: ConnectorStatus[] = [
      { name: "b", health: "healthy" },
      { name: "a", health: "error" },
    ];
    trayConnectorsMenu(rows);
    expect(rows.map((r) => r.name)).toEqual(["b", "a"]);
  });
});

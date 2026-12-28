import { describe, expect, it } from "vitest";
import type { ConnectorStatus } from "../../src/ipc/types";
import { TRAY_CONNECTORS_MAX, trayConnectorsMenu } from "../../src/lib/tray-connectors-menu";

const NO_NAMES: ReadonlyMap<string, string> = new Map();

// 2026-12-12 Windows smoke pass: the tray's Connectors submenu listed all ~120 known connectors,
// nearly all `not_configured`.
describe("trayConnectorsMenu", () => {
  it("lists only connectors the owner set up and left enabled", () => {
    const rows: ConnectorStatus[] = [
      { name: "airflow", health: "not_configured" },
      { name: "github", health: "healthy" },
      { name: "blame", health: "healthy", enabled: false },
    ];
    expect(trayConnectorsMenu(rows, NO_NAMES)).toEqual([
      { name: "github", label: "github", health: "healthy" },
    ]);
  });

  // 12.7.3: a paused connector with a broken token counted in the tooltip but was not listed.
  it("keeps a disabled connector while it needs attention, as the tooltip counts it", () => {
    const rows: ConnectorStatus[] = [
      { name: "github", health: "healthy" },
      { name: "google_photos", health: "error", enabled: false },
      { name: "drive", health: "degraded", enabled: false },
      { name: "blame", health: "healthy", enabled: false },
    ];
    expect(trayConnectorsMenu(rows, NO_NAMES).map((c) => c.name)).toEqual([
      "google_photos",
      "drive",
      "github",
    ]);
  });

  it("puts connectors needing attention first, then degraded, then by name", () => {
    const rows: ConnectorStatus[] = [
      { name: "slack", health: "healthy" },
      { name: "drive", health: "rate_limited" },
      { name: "gmail", health: "unauthenticated" },
      { name: "aws", health: "healthy" },
      { name: "jira", health: "error" },
    ];
    expect(trayConnectorsMenu(rows, NO_NAMES).map((c) => c.name)).toEqual([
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
    const menu = trayConnectorsMenu(rows, NO_NAMES);
    expect(menu).toHaveLength(TRAY_CONNECTORS_MAX);
    expect(menu[0]?.name).toBe("zz-broken");
  });

  it("shows each connector's name and keeps its id for the click", () => {
    const rows: ConnectorStatus[] = [
      { name: "blame", health: "healthy" },
      { name: "google_drive", health: "healthy" },
      { name: "teams", health: "healthy" },
      { name: "github_actions", health: "rate_limited" },
    ];
    const names = new Map([
      ["blame", "Git Blame"],
      ["google_drive", "Google Drive"],
      ["github_actions", "GitHub Actions"],
    ]);
    expect(trayConnectorsMenu(rows, names)).toEqual([
      { name: "github_actions", label: "GitHub Actions", health: "rate_limited" },
      { name: "blame", label: "Git Blame", health: "healthy" },
      { name: "google_drive", label: "Google Drive", health: "healthy" },
      // Not in the catalog (yet): the id.
      { name: "teams", label: "teams", health: "healthy" },
    ]);
  });

  it("does not reorder the caller's array", () => {
    const rows: ConnectorStatus[] = [
      { name: "b", health: "healthy" },
      { name: "a", health: "error" },
    ];
    trayConnectorsMenu(rows, NO_NAMES);
    expect(rows.map((r) => r.name)).toEqual(["b", "a"]);
  });
});

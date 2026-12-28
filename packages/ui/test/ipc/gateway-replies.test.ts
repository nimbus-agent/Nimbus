import { describe, expect, it, vi } from "vitest";
import { toConnectorStatuses } from "../../src/ipc/connector-status";
import { diagConnectorCount, diagItemCount, getMeta } from "../../src/ipc/gateway-replies";

// Fixtures here are the gateway's REAL reply shapes (the file each cites), not what the UI wished
// it sent: the v12.7.0 smoke pass found five methods read under field names the gateway never sends.

describe("db.getMeta — { value: string | null } (diagnostics-rpc.ts rpcDbGetMeta)", () => {
  it("unwraps the value and sends the key", async () => {
    const call = vi.fn(async () => ({ value: "2026-12-11" }));
    expect(await getMeta({ call }, "onboarding_completed")).toBe("2026-12-11");
    expect(call).toHaveBeenCalledWith("db.getMeta", { key: "onboarding_completed" });
  });

  it("maps an unset key to null", async () => {
    expect(await getMeta({ call: async () => ({ value: null }) }, "k")).toBeNull();
  });

  it("maps a malformed reply to null rather than a truthy wrapper object", async () => {
    expect(await getMeta({ call: async () => null }, "k")).toBeNull();
    expect(await getMeta({ call: async () => ({}) }, "k")).toBeNull();
  });
});

describe("diag.snapshot — index.totalItems + connectorHealth[] (diagnostics-rpc.ts rpcDiagSnapshot)", () => {
  const snap = {
    gateway: { version: "12.7.0", uptimeMs: 5 },
    connectorHealth: [
      { connectorId: "github", state: "healthy" as const },
      { connectorId: "slack", state: "unauthenticated" as const },
    ],
    index: { totalItems: 81, indexSizeBytes: 10 },
  };

  it("derives the item and connector counts", () => {
    expect(diagItemCount(snap)).toBe(81);
    expect(diagConnectorCount(snap)).toBe(2);
  });

  it("does not count a connector nobody set up", () => {
    const connectorHealth = [
      { connectorId: "github", state: "healthy" as const },
      { connectorId: "jira", state: "not_configured" as const },
      { connectorId: "slack", state: "paused" as const },
    ];
    expect(diagConnectorCount({ connectorHealth })).toBe(2);
  });

  it("is zero for a null or partial snapshot", () => {
    expect(diagItemCount(null)).toBe(0);
    expect(diagConnectorCount(undefined)).toBe(0);
    expect(diagItemCount({})).toBe(0);
    expect(diagConnectorCount({})).toBe(0);
  });
});

describe("connector.listStatus — SyncStatus rows (sync/types.ts)", () => {
  it("maps serviceId/healthState to the UI's name/health", () => {
    const rows = [
      {
        serviceId: "github",
        status: "ok",
        lastSyncAt: 1,
        nextSyncAt: 2,
        intervalMs: 120_000,
        itemCount: 7,
        lastError: null,
        consecutiveFailures: 0,
        healthState: "degraded",
        depth: "full",
        enabled: false,
      },
    ];
    expect(toConnectorStatuses(rows)).toEqual([
      {
        name: "github",
        health: "degraded",
        lastSyncAt: new Date(1).toISOString(),
        itemCount: 7,
        intervalMs: 120_000,
        depth: "full",
        enabled: false,
      },
    ]);
  });

  // The 2026-12-12 Windows smoke pass: every tile said "not synced yet", GitHub included, because
  // the gateway's `lastSyncAt` (epoch ms) was never copied into the UI row.
  it("carries lastSyncAt (epoch ms on the wire) as an ISO string, and drops null or junk", () => {
    const at = Date.UTC(2026, 11, 12, 9, 0, 0);
    const [synced, never, junk] = toConnectorStatuses([
      { serviceId: "github", healthState: "healthy", lastSyncAt: at },
      { serviceId: "slack", healthState: "healthy", lastSyncAt: null },
      { serviceId: "jira", healthState: "healthy", lastSyncAt: "yesterday" },
    ]);
    const [huge, inf] = toConnectorStatuses([
      { serviceId: "x", healthState: "healthy", lastSyncAt: 1e20 },
      { serviceId: "y", healthState: "healthy", lastSyncAt: Number.POSITIVE_INFINITY },
    ]);
    expect(huge?.name).toBe("x");
    expect(huge).not.toHaveProperty("lastSyncAt");
    expect(inf).not.toHaveProperty("lastSyncAt");
    expect(synced?.lastSyncAt).toBe("2026-12-12T09:00:00.000Z");
    expect(never).not.toHaveProperty("lastSyncAt");
    expect(junk).not.toHaveProperty("lastSyncAt");
  });
});

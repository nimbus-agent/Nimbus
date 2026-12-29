import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/ipc/client");
const rolePacks = vi.hoisted(() => ({ catalog: null as unknown }));
vi.mock("../../src/hooks/useRolePacks", () => ({ useRolePacks: () => rolePacks }));

import { callMock, subscribeMock } from "../../src/ipc/__mocks__/client";
import { runningSyncs } from "../../src/ipc/sync-progress";
import { Syncing } from "../../src/pages/onboarding/Syncing";
import { ConnectorsPanel } from "../../src/pages/settings/ConnectorsPanel";
import { useNimbusStore } from "../../src/store";

const NOW = 50_000_000;
const row = (progress: unknown, serviceId = "jira") => ({
  serviceId,
  healthState: "healthy",
  progress,
});
const working = (silentMs: number, now = NOW) => ({
  phase: "working",
  startedAt: now - 190_000,
  itemsSaved: 1_240,
  lastActivityAt: now - silentMs,
});
const textOf = (progress: unknown) => runningSyncs([row(progress)], NOW)[0];

describe("runningSyncs", () => {
  it("says for each state whether the sync works, waits or may be stuck", () => {
    expect(textOf(working(1_000))).toEqual({
      service: "jira",
      text: "1,240 items in 3m 10s; last activity 1s ago",
      quiet: false,
    });
    expect(textOf(working(120_000))).toEqual({
      service: "jira",
      text: "1,240 items in 3m 10s; no sign of life for 2m 0s, it may be stuck",
      quiet: true,
    });
    const waiting = { ...working(900_000), phase: "waiting", waitingUntil: NOW + 40_000 };
    expect(textOf(waiting)).toMatchObject({
      text: "1,240 items in 3m 10s; request limit of the service, goes on in 40s",
      quiet: false,
    });
    expect(textOf({ phase: "queued", queuedBehind: 2 })?.text).toBe("queued behind 2 other syncs");
    expect(textOf({ phase: "queued", queuedBehind: 0 })?.text).toBe("queued, starts next");
  });

  it("leaves out what does not run, what nobody set up and what it does not understand", () => {
    const unset = { ...row(working(0), "slack"), healthState: "not_configured" };
    const rows = [row(undefined), row({ phase: "new word" }), unset, null, "x"];
    expect(runningSyncs(rows, NOW)).toEqual([]);
    expect(runningSyncs({ rows }, NOW)).toEqual([]);
  });
});

describe("the pages that show it", () => {
  let rows: unknown[] = [];
  beforeEach(() => {
    rolePacks.catalog = {
      agents: [],
      connectors: [{ kind: "builtin", id: "jira", displayName: "Jira" }],
    };
    callMock.mockReset();
    subscribeMock.mockReset();
    subscribeMock.mockResolvedValue(() => undefined);
    callMock.mockImplementation(async (method: string) => {
      if (method === "connector.listStatus") return rows;
      return method === "diag.snapshot" ? { index: { totalItems: 1 }, connectorHealth: [] } : null;
    });
    useNimbusStore.setState({ connectionState: "connected" });
  });

  for (const [page, Page] of [
    ["Settings > Connectors", ConnectorsPanel],
    ["the set-up step", Syncing],
  ] as const) {
    it(`${page} names each running sync and how far it is`, async () => {
      rows = [row(working(1_000, Date.now())), { serviceId: "github", healthState: "healthy" }];
      render(<Page />, { wrapper: MemoryRouter });
      const now = within(await screen.findByRole("region", { name: "Syncing now" }));
      expect(now.getByText("Jira")).toBeTruthy();
      expect(now.getByText(/^1,240 items in 3m/)).toBeTruthy();
      expect(now.getAllByRole("listitem")).toHaveLength(1);
    });
  }

  it("shows nothing when no sync runs", async () => {
    rows = [{ serviceId: "jira", healthState: "healthy" }];
    render(<ConnectorsPanel />, { wrapper: MemoryRouter });
    await screen.findByTestId("connector-row-jira");
    expect(screen.queryByRole("region", { name: "Syncing now" })).toBeNull();
  });
});

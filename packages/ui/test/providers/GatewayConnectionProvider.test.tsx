import { act, render, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Handler<T> = (payload: T) => void;
const connectionHandlers: Handler<string>[] = [];
const callMock = vi.fn<(method: string, params?: unknown) => Promise<unknown>>();

vi.mock("../../src/ipc/client", async () => {
  return {
    createIpcClient: () => ({
      call: callMock,
      subscribe: async () => () => {},
      onConnectionState: async (h: Handler<string>) => {
        connectionHandlers.push(h);
        return () => {};
      },
    }),
  };
});

import { GatewayConnectionProvider } from "../../src/providers/GatewayConnectionProvider";
import { useNimbusStore } from "../../src/store";

function Consumer({ onPath }: { onPath: (p: string) => void }) {
  const loc = useLocation();
  onPath(loc.pathname);
  return null;
}

async function renderAndConnect(initialEntry: string) {
  const seen: string[] = [];
  const { rerender } = render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <GatewayConnectionProvider>
        <Consumer onPath={(p) => seen.push(p)} />
      </GatewayConnectionProvider>
    </MemoryRouter>,
  );
  await waitFor(() => expect(connectionHandlers.length).toBeGreaterThan(0));
  connectionHandlers[0]?.("connected");
  return { seen, rerender };
}

describe("GatewayConnectionProvider", () => {
  beforeEach(() => {
    connectionHandlers.length = 0;
    callMock.mockReset();
    useNimbusStore.setState({ connectionState: "initializing" });
  });

  it("mirrors connection state into the store", async () => {
    render(
      <MemoryRouter>
        <GatewayConnectionProvider>
          <div>child</div>
        </GatewayConnectionProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(connectionHandlers.length).toBeGreaterThan(0));
    connectionHandlers[0]?.("connected");

    await waitFor(() => expect(useNimbusStore.getState().connectionState).toBe("connected"));
  });

  it.each([
    { label: "has items", indexTotalItems: 5, connectorCount: 2 },
    { label: "zero items but meta non-null", indexTotalItems: 0, connectorCount: 0 },
  ])("routes to / when meta is non-null ($label)", async ({ indexTotalItems, connectorCount }) => {
    callMock.mockImplementation(async (method) => {
      if (method === "diag.snapshot")
        return {
          index: { totalItems: indexTotalItems },
          connectorHealth: Array.from({ length: connectorCount }, () => ({ serviceId: "svc" })),
        };
      if (method === "db.getMeta") return { value: "true" };
      throw new Error(`unexpected method ${method}`);
    });
    const { seen, rerender } = await renderAndConnect("/onboarding/welcome");
    await waitFor(() => expect(seen.at(-1)).toBe("/"));
    rerender(<div />);
  });

  it("routes to /onboarding/welcome on first connected when no data and no meta", async () => {
    callMock.mockImplementation(async (method) => {
      if (method === "diag.snapshot")
        return {
          index: { totalItems: 0 },
          connectorHealth: Array.from({ length: 0 }, () => ({ serviceId: "svc" })),
        };
      if (method === "db.getMeta") return { value: null };
      throw new Error(`unexpected method ${method}`);
    });
    const { seen, rerender } = await renderAndConnect("/");
    await waitFor(() => expect(seen.at(-1)).toBe("/onboarding/welcome"));
    rerender(<div />);
  });

  it("treats an install whose only connector rows are not_configured as fresh", async () => {
    callMock.mockImplementation(async (method) => {
      if (method === "diag.snapshot")
        return {
          index: { totalItems: 0 },
          connectorHealth: [
            { connectorId: "github", state: "not_configured" },
            { connectorId: "jira", state: "not_configured" },
          ],
        };
      if (method === "db.getMeta") return { value: null };
      throw new Error(`unexpected method ${method}`);
    });
    const { seen, rerender } = await renderAndConnect("/");
    await waitFor(() => expect(seen.at(-1)).toBe("/onboarding/welcome"));
    rerender(<div />);
  });

  it("fires runFirstConnect only once when 'connected' arrives twice", async () => {
    callMock.mockImplementation(async (method) => {
      if (method === "diag.snapshot")
        return {
          index: { totalItems: 1 },
          connectorHealth: Array.from({ length: 1 }, () => ({ serviceId: "svc" })),
        };
      if (method === "db.getMeta") return { value: "true" };
      throw new Error(`unexpected method ${method}`);
    });
    const { rerender } = await renderAndConnect("/");
    await waitFor(() => expect(callMock).toHaveBeenCalledTimes(2));
    const callCountAfterFirst = callMock.mock.calls.length;
    connectionHandlers[0]?.("connected");
    await new Promise((r) => setTimeout(r, 50));
    expect(callMock.mock.calls).toHaveLength(callCountAfterFirst);
    rerender(<div />);
  });

  it("exhausts MAX_ATTEMPTS without throwing when all IPC calls fail", async () => {
    vi.useFakeTimers();
    callMock.mockRejectedValue(new Error("always fails"));
    render(
      <MemoryRouter initialEntries={["/"]}>
        <GatewayConnectionProvider>
          <div />
        </GatewayConnectionProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(connectionHandlers.length).toBeGreaterThan(0));
    act(() => {
      connectionHandlers[0]?.("connected");
    });
    await vi.runAllTimersAsync();
    expect(callMock.mock.calls.length).toBeGreaterThanOrEqual(5);
    vi.useRealTimers();
  });
});

import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { listeners } = vi.hoisted(() => ({
  listeners: new Map<string, (e: { payload: unknown }) => void>(),
}));

vi.mock("../../src/ipc/client");
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (e: { payload: unknown }) => void) => {
    listeners.set(event, handler);
    return () => listeners.delete(event);
  }),
}));

import { useActiveProfileSync } from "../../src/hooks/useActiveProfileSync";
import { profileListMock } from "../../src/ipc/__mocks__/client";
import { useNimbusStore } from "../../src/store";

beforeEach(() => {
  listeners.clear();
  profileListMock.mockReset();
  useNimbusStore.setState({ active: null, profiles: [], connectionState: "initializing" });
});

describe("useActiveProfileSync", () => {
  it("reads the active profile once connected, and not before", async () => {
    profileListMock.mockResolvedValue({
      profiles: [{ name: "work", active: true }],
      active: "work",
    });
    renderHook(() => useActiveProfileSync());
    await act(async () => {});
    expect(profileListMock).not.toHaveBeenCalled();
    act(() => useNimbusStore.setState({ connectionState: "connected" }));
    await waitFor(() => expect(useNimbusStore.getState().active).toBe("work"));
  });

  it("reads it again on profile://switched (a switch from the app or the CLI)", async () => {
    useNimbusStore.setState({ connectionState: "connected" });
    profileListMock.mockResolvedValueOnce({ profiles: [], active: null });
    renderHook(() => useActiveProfileSync());
    await waitFor(() => expect(listeners.has("profile://switched")).toBe(true));
    profileListMock.mockResolvedValueOnce({
      profiles: [{ name: "smoketest", active: true }],
      active: "smoketest",
    });
    await act(async () =>
      listeners.get("profile://switched")?.({ payload: { name: "smoketest" } }),
    );
    await waitFor(() => expect(useNimbusStore.getState().active).toBe("smoketest"));
  });

  it("keeps the last value when the read fails", async () => {
    useNimbusStore.setState({ connectionState: "connected", active: "work" });
    profileListMock.mockRejectedValue(new Error("ERR_GATEWAY_OFFLINE"));
    renderHook(() => useActiveProfileSync());
    await waitFor(() => expect(profileListMock).toHaveBeenCalled());
    await act(async () => {});
    expect(useNimbusStore.getState().active).toBe("work");
  });
});

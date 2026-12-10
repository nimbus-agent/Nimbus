import { act, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, listenMap } = vi.hoisted(() => ({
  invokeMock: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  listenMap: {} as Record<string, Array<(e: { payload: unknown }) => void>>,
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, payload: unknown) => invokeMock(cmd, payload),
}));
vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => undefined),
  listen: vi.fn(async (event: string, cb: (e: { payload: unknown }) => void) => {
    if (listenMap[event] === undefined) listenMap[event] = [];
    listenMap[event].push(cb);
    return () => {
      listenMap[event] = (listenMap[event] ?? []).filter((x) => x !== cb);
    };
  }),
}));

import { RootLayout } from "../../src/layouts/RootLayout";
import { useNimbusStore } from "../../src/store";

function fire(payload: unknown): void {
  for (const cb of listenMap["profile://switched"] ?? []) act(() => cb({ payload }));
}

async function mounted(): Promise<void> {
  render(
    <MemoryRouter>
      <RootLayout />
    </MemoryRouter>,
  );
  await waitFor(() => expect(listenMap["profile://switched"]).toBeDefined());
}

beforeEach(() => {
  for (const k of Object.keys(listenMap)) delete listenMap[k];
  invokeMock.mockReset();
  invokeMock.mockResolvedValue([]);
  useNimbusStore.setState({ switchNotice: null, connectionState: "connected" });
});

describe("RootLayout — profile://switched (Phase 9 slice 5b, B1 S4-F8)", () => {
  it("records what the shell did, and never restarts or reloads the window itself", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...globalThis.location, reload });
    await mounted();
    fire({ name: "work", restart: "afterApprovals" });
    expect(useNimbusStore.getState().switchNotice).toEqual({
      name: "work",
      restart: "afterApprovals",
    });
    expect(reload).not.toHaveBeenCalled();
    expect(invokeMock.mock.calls.map((c) => c[0])).not.toContain("plugin:app|restart");
    vi.unstubAllGlobals();
  });

  it("ignores a payload that is not the shell's", async () => {
    await mounted();
    fire({ name: "work" });
    fire({ name: " ", restart: "now" });
    fire({ name: "work", restart: "applied" });
    fire("work");
    expect(useNimbusStore.getState().switchNotice).toBeNull();
  });

  it("marks a `now` restart applied once the bridge has dropped and come back", async () => {
    await mounted();
    fire({ name: "work", restart: "now" });
    expect(useNimbusStore.getState().switchNotice?.restart).toBe("now");
    act(() => useNimbusStore.setState({ connectionState: "disconnected" }));
    expect(useNimbusStore.getState().switchNotice?.restart).toBe("now");
    act(() => useNimbusStore.setState({ connectionState: "connected" }));
    await waitFor(() =>
      expect(useNimbusStore.getState().switchNotice).toEqual({ name: "work", restart: "applied" }),
    );
  });

  it("never marks a waiting or manual restart applied across a reconnect", async () => {
    await mounted();
    for (const restart of ["afterApprovals", "manual"] as const) {
      fire({ name: "work", restart });
      act(() => useNimbusStore.setState({ connectionState: "disconnected" }));
      act(() => useNimbusStore.setState({ connectionState: "connected" }));
      expect(useNimbusStore.getState().switchNotice).toEqual({ name: "work", restart });
    }
  });

  it("a restart whose stop failed turns `now` into the manual restart, and stays there", async () => {
    await mounted();
    fire({ name: "work", restart: "now" });
    fire({ name: "work", restart: "manual" });
    act(() => useNimbusStore.setState({ connectionState: "disconnected" }));
    act(() => useNimbusStore.setState({ connectionState: "connected" }));
    expect(useNimbusStore.getState().switchNotice).toEqual({ name: "work", restart: "manual" });
  });
});

import { act, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The 2026-12-12 Windows smoke pass: the Quick Query popup showed the whole app. The first
// `connected` event routed every window to `/` (replacing `/quick` and `/hitl-popup`), and both
// popups sat inside the main window's sidebar layout. These tests mount the real route tree.

type Handler<T> = (payload: T) => void;
const { connectionHandlers, callMock, invokeMock } = vi.hoisted(() => ({
  connectionHandlers: [] as Array<(s: string) => void>,
  callMock: vi.fn<(method: string, params?: unknown) => Promise<unknown>>(),
  invokeMock: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(),
}));

vi.mock("../../src/ipc/client", () => ({
  createIpcClient: () => ({
    call: callMock,
    profileList: async () => ({ profiles: [], active: null }),
    subscribe: async () => () => {},
    onConnectionState: async (h: Handler<string>) => {
      connectionHandlers.push(h);
      return () => {};
    },
  }),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => undefined),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ close: vi.fn(async () => undefined) }),
}));

import { appRoutes } from "../../src/routes";
import { useNimbusStore } from "../../src/store";

function mount(path: string) {
  const router = createMemoryRouter(appRoutes, { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

async function connect(): Promise<void> {
  await waitFor(() => expect(connectionHandlers.length).toBeGreaterThan(0));
  await act(async () => {
    for (const h of connectionHandlers) h("connected");
  });
}

describe("the shell's popup routes", () => {
  beforeEach(() => {
    connectionHandlers.length = 0;
    callMock.mockReset();
    // A returning user: the main window's first-connect routing would go to `/`.
    callMock.mockImplementation(async (method) => {
      if (method === "diag.snapshot") return { index: { totalItems: 5 }, connectorHealth: [] };
      if (method === "db.getMeta") return { value: "2026-01-01" };
      return null;
    });
    invokeMock.mockReset();
    invokeMock.mockResolvedValue([]);
    useNimbusStore.setState({ connectionState: "initializing" });
    for (const r of useNimbusStore.getState().pending) {
      useNimbusStore.getState().resolve(r.requestId, false);
    }
  });

  it("keeps Quick Query on /quick after connecting, without the main window's sidebar", async () => {
    const router = mount("/quick");
    await connect();
    expect(await screen.findByPlaceholderText("Ask Nimbus…")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
    expect(router.state.location.pathname).toBe("/quick");
    expect(callMock).not.toHaveBeenCalledWith("diag.snapshot", expect.anything());
    expect(callMock).not.toHaveBeenCalledWith("diag.snapshot");
    expect(screen.queryByRole("link", { name: /Dashboard/ })).toBeNull();
  });

  it("shows the HITL popup's pending request on /hitl-popup after connecting", async () => {
    invokeMock.mockImplementation(async (cmd) =>
      cmd === "get_pending_hitl"
        ? [{ request_id: "r1", prompt: "Create test.md?", received_at_ms: 1 }]
        : [],
    );
    const router = mount("/hitl-popup");
    await connect();
    expect(await screen.findByText("Create test.md?")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/hitl-popup");
    expect(screen.queryByRole("link", { name: /Dashboard/ })).toBeNull();
  });

  it("still routes the main window on first connect", async () => {
    const router = mount("/onboarding/welcome");
    await connect();
    await waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });
});

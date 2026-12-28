import { emit } from "@tauri-apps/api/event";
import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { invokeMock, listenHandlers } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  listenHandlers: new Map<string, Array<(e: { payload: unknown }) => void>>(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, ...rest: unknown[]) => invokeMock(cmd, ...rest),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (e: { payload: unknown }) => void) => {
    const arr = listenHandlers.get(event) ?? [];
    arr.push(handler);
    listenHandlers.set(event, arr);
    return () => {
      const current = listenHandlers.get(event) ?? [];
      listenHandlers.set(
        event,
        current.filter((f) => f !== handler),
      );
    };
  }),
  emit: vi.fn(async () => undefined),
}));

import { isTrayRoute, RootLayout } from "../../src/layouts/RootLayout";
import { useNimbusStore } from "../../src/store";

function fire(event: string, payload: unknown): void {
  for (const h of listenHandlers.get(event) ?? []) h({ payload });
}

describe("RootLayout", () => {
  beforeEach(() => {
    listenHandlers.clear();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue([]);
    useNimbusStore.setState({ connectionState: "connected" });
    useNimbusStore.getState().setConnectors([]);
    for (const r of useNimbusStore.getState().pending) {
      useNimbusStore.getState().resolve(r.requestId, false);
    }
  });

  const renderWith = () =>
    render(
      <MemoryRouter>
        <Routes>
          <Route element={<RootLayout />}>
            <Route index element={<div>child</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

  it("sends the tray the connector counts its tooltip names", async () => {
    useNimbusStore.getState().recomputeAggregate([
      { name: "gmail", health: "unauthenticated" },
      { name: "drive", health: "error" },
      { name: "slack", health: "rate_limited" },
    ]);
    renderWith();
    await waitFor(() =>
      expect(vi.mocked(emit)).toHaveBeenCalledWith("tray://state-changed", {
        icon: "red",
        badge: 0,
        red: 2,
        amber: 1,
      }),
    );
  });

  it("does not render the offline banner when connected", async () => {
    renderWith();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.queryByText(/Gateway is not running/i)).toBeNull();
    expect(screen.getByText("child")).toBeTruthy();
  });

  it("renders the offline banner when disconnected", async () => {
    useNimbusStore.setState({ connectionState: "disconnected" });
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "supervisor_state"
        ? {
            phase: "running",
            logPath: null,
            gatewayVersion: null,
            appVersion: "12.3.0",
            detail: null,
          }
        : [],
    );
    renderWith();
    // Before the supervisor's first state the banner says it is starting.
    expect(screen.getByText("Starting Nimbus…")).toBeTruthy();
    expect(await screen.findByText(/Gateway is not running/i)).toBeTruthy();
    expect(screen.getByText("child")).toBeTruthy();
  });

  it("enqueues a consent request when consent://request fires", async () => {
    renderWith();
    await waitFor(() => expect(listenHandlers.get("consent://request")?.length).toBeGreaterThan(0));
    act(() => {
      fire("consent://request", {
        request_id: "r1",
        prompt: "Delete file?",
        details: { path: "/home/nimbus-test/a" },
        received_at_ms: 1,
      });
    });
    expect(useNimbusStore.getState().pending.map((p) => p.requestId)).toEqual(["r1"]);
  });

  it("enqueues a consent request without details when the field is absent", async () => {
    renderWith();
    await waitFor(() => expect(listenHandlers.get("consent://request")?.length).toBeGreaterThan(0));
    act(() => {
      fire("consent://request", {
        request_id: "r2",
        prompt: "Send?",
        received_at_ms: 2,
      });
    });
    const head = useNimbusStore.getState().pending[0];
    expect(head?.requestId).toBe("r2");
    expect(head?.details).toBeUndefined();
  });

  it("resolves a pending request when consent://resolved fires", async () => {
    renderWith();
    await waitFor(() =>
      expect(listenHandlers.get("consent://resolved")?.length).toBeGreaterThan(0),
    );
    act(() => {
      useNimbusStore.getState().enqueue({ requestId: "r3", prompt: "p", receivedAtMs: 1 });
    });
    act(() => {
      fire("consent://resolved", { request_id: "r3", approved: true });
    });
    expect(useNimbusStore.getState().pending).toHaveLength(0);
  });

  it("navigates and highlights a connector when tray://open-connector fires", async () => {
    renderWith();
    await waitFor(() =>
      expect(listenHandlers.get("tray://open-connector")?.length).toBeGreaterThan(0),
    );
    act(() => {
      fire("tray://open-connector", { name: "github" });
    });
    expect(useNimbusStore.getState().highlightConnector).toBe("github");
  });

  it("returns to the dashboard from another route when tray://open-connector fires", async () => {
    render(
      <MemoryRouter initialEntries={["/settings"]}>
        <Routes>
          <Route element={<RootLayout />}>
            <Route index element={<div>child</div>} />
            <Route path="settings" element={<div>settings page</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText("settings page")).toBeTruthy();
    await waitFor(() =>
      expect(listenHandlers.get("tray://open-connector")?.length).toBeGreaterThan(0),
    );
    act(() => {
      fire("tray://open-connector", { name: "github" });
    });
    expect(await screen.findByText("child")).toBeTruthy();
    expect(screen.queryByText("settings page")).toBeNull();
  });

  it("opens the settings page the tray names (tray://navigate)", async () => {
    render(
      <MemoryRouter>
        <Routes>
          <Route element={<RootLayout />}>
            <Route index element={<div>child</div>} />
            <Route path="settings/updates" element={<div>updates page</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => expect(listenHandlers.get("tray://navigate")?.length).toBeGreaterThan(0));
    act(() => {
      fire("tray://navigate", "/settings/updates");
    });
    expect(await screen.findByText("updates page")).toBeTruthy();
  });

  it("opens Settings → Updates on load when the shell suggests a rollback", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "desktop_update_status" ? { rollback: { suggested: true } } : [],
    );
    render(
      <MemoryRouter>
        <Routes>
          <Route element={<RootLayout />}>
            <Route index element={<div>child</div>} />
            <Route path="settings/updates" element={<div>updates page</div>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText("updates page")).toBeTruthy();
  });

  it("stays put on load when no rollback is suggested", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "desktop_update_status" ? { rollback: { suggested: false } } : [],
    );
    renderWith();
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("desktop_update_status"));
    expect(screen.getByText("child")).toBeTruthy();
  });

  it("ignores a tray route outside the settings pages", async () => {
    renderWith();
    await waitFor(() => expect(listenHandlers.get("tray://navigate")?.length).toBeGreaterThan(0));
    act(() => {
      fire("tray://navigate", "https://example.com");
    });
    expect(screen.getByText("child")).toBeTruthy();
  });

  it("isTrayRoute accepts only Approvals and the settings pages", () => {
    expect(isTrayRoute("/settings")).toBe(true);
    expect(isTrayRoute("/settings/updates")).toBe(true);
    // The tray Connectors submenu's "All connectors…" (src-tauri/src/tray.rs ALL_CONNECTORS_ROUTE).
    expect(isTrayRoute("/settings/connectors")).toBe(true);
    expect(isTrayRoute("/approvals")).toBe(true);
    for (const bad of [
      "/",
      "/approvals/x",
      "/approvalsx",
      "/settings/../x",
      "/settings/updates/x",
      "//evil",
      "/settingsx",
      1,
      null,
    ]) {
      expect(isTrayRoute(bad)).toBe(false);
    }
  });

  it("recovers pending requests from get_pending_hitl on mount", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "get_pending_hitl") {
        return [
          { request_id: "recovered", prompt: "x", details: { k: "v" }, received_at_ms: 3 },
          { request_id: "no-details", prompt: "y", received_at_ms: 4 },
        ];
      }
      return undefined;
    });
    renderWith();
    await waitFor(() =>
      expect(useNimbusStore.getState().pending.map((p) => p.requestId)).toEqual([
        "recovered",
        "no-details",
      ]),
    );
  });

  it("maps action_type to actionType on a live request and on a recovered one", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "get_pending_hitl") {
        return [
          { request_id: "rec", prompt: "x", action_type: "data.delete", received_at_ms: 3 },
          { request_id: "rec-old", prompt: "y", action_type: null, received_at_ms: 4 },
        ];
      }
      return undefined;
    });
    renderWith();
    await waitFor(() => expect(useNimbusStore.getState().pending).toHaveLength(2));
    await waitFor(() => expect(listenHandlers.get("consent://request")?.length).toBeGreaterThan(0));
    act(() => {
      fire("consent://request", {
        request_id: "live",
        prompt: "p",
        action_type: "extension.migrate",
        received_at_ms: 5,
      });
    });
    const byId = Object.fromEntries(
      useNimbusStore.getState().pending.map((p) => [p.requestId, p.actionType]),
    );
    expect(byId).toEqual({ rec: "data.delete", "rec-old": undefined, live: "extension.migrate" });
  });

  it("carries confirm_text on a live and a recovered request, and drops an empty one", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "get_pending_hitl") {
        return [
          { request_id: "rec-c", prompt: "x", confirm_text: "svc/target", received_at_ms: 3 },
          { request_id: "rec-e", prompt: "y", confirm_text: "", received_at_ms: 4 },
        ];
      }
      return undefined;
    });
    renderWith();
    await waitFor(() => expect(useNimbusStore.getState().pending).toHaveLength(2));
    await waitFor(() => expect(listenHandlers.get("consent://request")?.length).toBeGreaterThan(0));
    act(() => {
      fire("consent://request", {
        request_id: "live-c",
        prompt: "p",
        confirm_text: "svc/other",
        received_at_ms: 5,
      });
      fire("consent://request", {
        request_id: "live-e",
        prompt: "p",
        confirm_text: "",
        received_at_ms: 6,
      });
    });
    const byId = Object.fromEntries(
      useNimbusStore.getState().pending.map((p) => [p.requestId, p.confirmText]),
    );
    expect(byId).toEqual({
      "rec-c": "svc/target",
      "rec-e": undefined,
      "live-c": "svc/other",
      "live-e": undefined,
    });
  });

  it("tolerates get_pending_hitl returning nothing or failing", async () => {
    invokeMock.mockResolvedValue(null);
    const first = renderWith();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(useNimbusStore.getState().pending).toHaveLength(0);
    first.unmount();
    invokeMock.mockRejectedValue(new Error("bridge down"));
    renderWith();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByText("child")).toBeTruthy();
    expect(useNimbusStore.getState().pending).toHaveLength(0);
  });
});

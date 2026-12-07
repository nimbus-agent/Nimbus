import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (e: { payload: unknown }) => void;
const { invokeMock, handlers } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string) => Promise<unknown>>(),
  handlers: new Map<string, Handler[]>(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, h: Handler) => {
    handlers.set(event, [...(handlers.get(event) ?? []), h]);
    return () => {
      handlers.set(
        event,
        (handlers.get(event) ?? []).filter((f) => f !== h),
      );
    };
  }),
}));

import { GatewayStatusBanner } from "../../src/components/GatewayOfflineBanner";

type Phase = "starting" | "checking" | "running" | "failed" | "newer-gateway" | "stopping";

function snapshot(phase: Phase, extra: Record<string, unknown> = {}) {
  return {
    phase,
    logPath: null,
    gatewayVersion: null,
    appVersion: "12.3.0",
    detail: null,
    ...extra,
  };
}

/** Renders with `supervisor_state` answering `snap`, and waits until it is applied. */
async function renderWith(snap: unknown, offline = false) {
  invokeMock.mockImplementation(async (cmd) => (cmd === "supervisor_state" ? snap : null));
  const r = render(<GatewayStatusBanner offline={offline} />);
  await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("supervisor_state"));
  await act(async () => {
    await Promise.resolve();
  });
  return r;
}

function fire(event: string, payload: unknown): void {
  for (const h of handlers.get(event) ?? []) h({ payload });
}

describe("GatewayStatusBanner", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    handlers.clear();
  });

  it("renders nothing when the gateway is running and the bridge is connected", async () => {
    const { container } = await renderWith(snapshot("running"));
    expect(container.firstChild).toBeNull();
  });

  it("offers Start Gateway when running but the bridge reports offline", async () => {
    await renderWith(snapshot("running"), true);
    expect(screen.getByText(/Gateway is not running\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: /start gateway/i })).toBeTruthy();
  });

  it("shows starting with no enabled button", async () => {
    await renderWith(snapshot("starting"));
    expect(screen.getByText("Starting Nimbus…")).toBeTruthy();
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows starting, never 'not running', before the supervisor's first state", async () => {
    invokeMock.mockImplementation(() => new Promise(() => undefined));
    render(<GatewayStatusBanner offline={true} />);
    expect(screen.getByText("Starting Nimbus…")).toBeTruthy();
    expect(screen.queryByText(/Gateway is not running/)).toBeNull();
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows checking as starting", async () => {
    await renderWith(snapshot("checking"));
    expect(screen.getByText("Starting Nimbus…")).toBeTruthy();
    expect((screen.getByRole("button") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the failure, the log path and the detail, and starts on click", async () => {
    await renderWith(
      snapshot("failed", { logPath: "C:\\logs\\gateway.log", detail: "port in use" }),
    );
    expect(screen.getByText("Nimbus could not start its gateway.")).toBeTruthy();
    expect(screen.getByText("Log: C:\\logs\\gateway.log")).toBeTruthy();
    expect(screen.getByText("port in use")).toBeTruthy();
    const button = screen.getByRole("button", { name: /start gateway/i }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    expect(invokeMock).toHaveBeenCalledWith("supervisor_start");
  });

  it("omits the log line when the failure has no log path", async () => {
    await renderWith(snapshot("failed"));
    expect(screen.queryByText(/^Log:/)).toBeNull();
  });

  it("explains a newer gateway with no button", async () => {
    await renderWith(snapshot("newer-gateway", { gatewayVersion: "13.0.0" }));
    expect(
      screen.getByText(
        "A newer Nimbus gateway (v13.0.0) is running than this app (v12.3.0). Update the app, or quit the other Nimbus.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows stopping", async () => {
    await renderWith(snapshot("stopping"));
    expect(screen.getByText("Stopping Nimbus…")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("follows supervisor://state events", async () => {
    const { container } = await renderWith(snapshot("running"));
    await waitFor(() => expect(handlers.get("supervisor://state")?.length).toBe(1));
    act(() => fire("supervisor://state", snapshot("failed")));
    expect(screen.getByText("Nimbus could not start its gateway.")).toBeTruthy();
    act(() => fire("supervisor://state", snapshot("running")));
    expect(container.firstChild).toBeNull();
  });

  it("ignores a malformed snapshot", async () => {
    const { container } = await renderWith([]);
    // Nothing valid has arrived: the banner keeps its pre-state "starting".
    expect(screen.getByText("Starting Nimbus…")).toBeTruthy();
    act(() => fire("supervisor://state", { phase: "exploded" }));
    expect(screen.getByText("Starting Nimbus…")).toBeTruthy();
    act(() => fire("supervisor://state", snapshot("running")));
    expect(container.firstChild).toBeNull();
  });

  it("invokes supervisor_start from the offline state", async () => {
    await renderWith(snapshot("running"), true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /start gateway/i }));
      await Promise.resolve();
    });
    expect(invokeMock).toHaveBeenCalledWith("supervisor_start");
  });

  it("shows the error when supervisor_start rejects", async () => {
    await renderWith(snapshot("failed"));
    invokeMock.mockRejectedValueOnce(new Error("the supervisor is not running"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /start gateway/i }));
      await Promise.resolve();
    });
    expect(screen.getByText(/the supervisor is not running/)).toBeInTheDocument();
  });

  it("shows a stringified error when supervisor_start rejects with a non-Error", async () => {
    await renderWith(snapshot("failed"));
    invokeMock.mockRejectedValueOnce("boom");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /start gateway/i }));
      await Promise.resolve();
    });
    expect(screen.getByText(/boom/)).toBeInTheDocument();
  });
});

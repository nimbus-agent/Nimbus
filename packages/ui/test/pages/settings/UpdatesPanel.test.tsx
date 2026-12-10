import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

const listeners = new Map<string, (e: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, cb: (e: { payload: unknown }) => void) => {
    listeners.set(event, cb);
    return Promise.resolve(() => listeners.delete(event));
  },
}));

import {
  AVAILABLE_EVENT,
  type DesktopUpdateView,
  PROGRESS_EVENT,
  SUGGESTED_EVENT,
  SUPERVISOR_EVENT,
  UpdatesPanel,
} from "../../../src/pages/settings/UpdatesPanel";

function view(over: Partial<DesktopUpdateView> = {}): DesktopUpdateView {
  return {
    channel: "managed",
    reason: null,
    currentVersion: "12.4.0",
    available: null,
    installing: false,
    lastError: null,
    rollback: {
      offer: null,
      refused: null,
      ready: null,
      preparing: false,
      rollingBack: false,
      suggested: false,
      rolledBack: null,
    },
    ...over,
  };
}

const AVAILABLE = { version: "12.5.0", date: null, notes: "Faster sync." };

beforeEach(() => {
  invokeMock.mockReset();
  listeners.clear();
});

describe("UpdatesPanel", () => {
  it("reads the local status on mount, without a network check", async () => {
    invokeMock.mockResolvedValueOnce(view());
    render(<UpdatesPanel />);
    expect(await screen.findByText("12.4.0")).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("desktop_update_status", undefined);
    expect(screen.getByText(/No update is waiting/)).toBeTruthy();
  });

  it("checks on request and offers the version found", async () => {
    invokeMock.mockResolvedValueOnce(view()).mockResolvedValueOnce(view({ available: AVAILABLE }));
    render(<UpdatesPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Check for updates" }));
    expect(await screen.findByRole("button", { name: "Install 12.5.0 and restart" })).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("desktop_update_check", undefined);
    expect(screen.getByText("Faster sync.")).toBeTruthy();
  });

  it("installs, shows the download progress, and disables the buttons", async () => {
    invokeMock
      .mockResolvedValueOnce(view({ available: AVAILABLE }))
      .mockImplementationOnce(() => new Promise(() => undefined));
    render(<UpdatesPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Install 12.5.0 and restart" }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("desktop_update_install", undefined),
    );
    await waitFor(() => expect(listeners.has(PROGRESS_EVENT)).toBe(true));
    listeners.get(PROGRESS_EVENT)?.({ payload: { downloaded: 25, total: 100 } });
    expect(await screen.findByText("Downloading the update…")).toBeTruthy();
    expect(screen.getByTestId("download-progress-bar").style.width).toBe("25%");
    expect(
      (screen.getByRole("button", { name: "Check for updates" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    listeners.get(PROGRESS_EVENT)?.({ payload: { downloaded: 100, total: 100 } });
    expect(await screen.findByText(/Nimbus will restart/)).toBeTruthy();
  });

  it("shows a refused install and re-reads the status", async () => {
    invokeMock
      .mockResolvedValueOnce(view({ available: AVAILABLE }))
      .mockRejectedValueOnce("no update is waiting; check for updates first")
      .mockResolvedValueOnce(view());
    render(<UpdatesPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Install 12.5.0 and restart" }));
    expect(await screen.findByText(/Update error: no update is waiting/)).toBeTruthy();
    await waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(3));
  });

  it("shows the last failed attempt", async () => {
    invokeMock.mockResolvedValueOnce(
      view({
        lastError: { targetVersion: "12.5.0", message: "the install failed: disk full", at: 1 },
      }),
    );
    render(<UpdatesPanel />);
    expect(
      await screen.findByText(
        "The update to 12.5.0 did not install: the install failed: disk full",
      ),
    ).toBeTruthy();
  });

  it.each([
    ["apt", "sudo apt upgrade"],
    ["yum", "sudo dnf upgrade"],
  ] as const)(
    "sends a %s install to the package manager, with no update buttons",
    async (channel, cmd) => {
      invokeMock.mockResolvedValueOnce(view({ channel }));
      render(<UpdatesPanel />);
      expect(await screen.findByText(cmd)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Check for updates" })).toBeNull();
    },
  );

  it("says why updates are off", async () => {
    invokeMock.mockResolvedValueOnce(
      view({
        channel: "unsupported",
        reason: "move Nimbus to the Applications folder to get updates",
      }),
    );
    render(<UpdatesPanel />);
    expect(
      await screen.findByText(
        "Updates are off: move Nimbus to the Applications folder to get updates.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Check for updates" })).toBeNull();
  });

  it("re-reads the status when the background check finds a version", async () => {
    invokeMock.mockResolvedValueOnce(view()).mockResolvedValueOnce(view({ available: AVAILABLE }));
    render(<UpdatesPanel />);
    await screen.findByText(/No update is waiting/);
    await waitFor(() => expect(listeners.has(AVAILABLE_EVENT)).toBe(true));
    listeners.get(AVAILABLE_EVENT)?.({ payload: "12.5.0" });
    expect(await screen.findByText("Nimbus 12.5.0 is available")).toBeTruthy();
    expect(invokeMock).toHaveBeenLastCalledWith("desktop_update_status", undefined);
  });

  it("drops the offer when a later check withdraws it (payload null)", async () => {
    invokeMock.mockResolvedValueOnce(view({ available: AVAILABLE })).mockResolvedValueOnce(view());
    render(<UpdatesPanel />);
    expect(await screen.findByText("Nimbus 12.5.0 is available")).toBeTruthy();
    await waitFor(() => expect(listeners.has(AVAILABLE_EVENT)).toBe(true));
    listeners.get(AVAILABLE_EVENT)?.({ payload: null });
    expect(await screen.findByText(/No update is waiting/)).toBeTruthy();
  });

  it.each([
    [SUGGESTED_EVENT, "12.3.0"],
    [SUPERVISOR_EVENT, { phase: "failed" }],
  ])("re-reads the status on %s, so a suggested rollback shows", async (event, payload) => {
    const suggested = view({
      currentVersion: "12.4.0",
      rollback: {
        ...view().rollback,
        offer: { previousVersion: "12.3.0", index: { kind: "keep" } },
        suggested: true,
      },
    });
    invokeMock.mockResolvedValueOnce(view()).mockResolvedValueOnce(suggested);
    render(<UpdatesPanel />);
    await screen.findByText(/No update is waiting/);
    await waitFor(() => expect(listeners.has(event)).toBe(true));
    listeners.get(event)?.({ payload });
    expect(await screen.findByTestId("rollback-suggested")).toBeTruthy();
  });

  it("shows a status error with a retry", async () => {
    invokeMock.mockRejectedValueOnce("boom").mockResolvedValueOnce(view());
    render(<UpdatesPanel />);
    expect(await screen.findByText(/Update error: boom/)).toBeTruthy();
  });
});

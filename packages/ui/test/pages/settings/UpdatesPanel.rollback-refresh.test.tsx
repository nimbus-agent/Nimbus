import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn<(cmd: string) => Promise<unknown>>();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (cmd: string) => invokeMock(cmd) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: () => Promise.resolve(() => undefined) }));

import { type DesktopUpdateView, UpdatesPanel } from "../../../src/pages/settings/UpdatesPanel";

const VIEW: DesktopUpdateView = {
  channel: "managed",
  reason: null,
  currentVersion: "12.5.0",
  available: null,
  installing: false,
  lastError: null,
  rollback: {
    offer: { previousVersion: "12.4.0", index: { kind: "keep" } },
    refused: null,
    ready: null,
    preparing: false,
    rollingBack: false,
    suggested: false,
    rolledBack: null,
  },
};

describe("UpdatesPanel: after a rollback command", () => {
  it("reads the status again and keeps the failure on screen", async () => {
    let status: DesktopUpdateView = VIEW;
    invokeMock.mockImplementation(async (cmd) => {
      if (cmd === "desktop_update_status") return status;
      status = { ...VIEW, currentVersion: "12.5.1" };
      throw new Error("download refused");
    });
    render(<UpdatesPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Roll back to 12.4.0…" }));
    expect(await screen.findByText("12.5.1")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(/download refused/)).toBeInTheDocument());
  });
});

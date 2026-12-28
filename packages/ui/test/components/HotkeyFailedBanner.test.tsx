import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn<(command: string) => Promise<unknown>>();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (command: string) => invokeMock(command) }));

import { HotkeyFailedBanner } from "../../src/components/HotkeyFailedBanner";

describe("HotkeyFailedBanner", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("shows the hotkey as this system writes it, and why it failed", async () => {
    invokeMock.mockResolvedValue({ hotkey: "Cmd+Shift+N", error: "already registered" });
    render(<HotkeyFailedBanner />);
    const text = (await screen.findByRole("alert")).textContent;
    expect(text).toContain("Quick-query hotkey (Cmd+Shift+N) could not be registered");
    expect(text).toContain("Details: already registered");
    expect(invokeMock).toHaveBeenCalledWith("hotkey_failure");
  });

  it.each([
    ["the hotkey works", () => Promise.resolve(null)],
    ["the shell does not answer", () => Promise.reject(new Error("no such command"))],
  ])("shows nothing when %s", async (_name, answer) => {
    invokeMock.mockImplementation(answer);
    const { container } = render(<HotkeyFailedBanner />);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(container.textContent).toBe("");
  });

  it("Dismiss hides the banner", async () => {
    invokeMock.mockResolvedValue({ hotkey: "Ctrl+Shift+N", error: "already registered" });
    render(<HotkeyFailedBanner />);
    fireEvent.click(await screen.findByRole("button", { name: /dismiss/i }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

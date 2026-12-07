import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));

import { StartupPanel } from "../../../src/pages/settings/StartupPanel";

beforeEach(() => invokeMock.mockReset());

describe("StartupPanel", () => {
  it("shows the checkbox checked from autostart_get", async () => {
    invokeMock.mockResolvedValueOnce(true);
    render(<StartupPanel />);
    const box = (await screen.findByRole("checkbox", {
      name: /start nimbus at login/i,
    })) as HTMLInputElement;
    await waitFor(() => expect(box.checked).toBe(true));
    expect(invokeMock).toHaveBeenCalledWith("autostart_get", undefined);
  });

  it("clicking it calls autostart_set(false) and renders the returned value", async () => {
    invokeMock.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    render(<StartupPanel />);
    const box = (await screen.findByRole("checkbox")) as HTMLInputElement;
    await waitFor(() => expect(box.checked).toBe(true));
    fireEvent.click(box);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("autostart_set", { enabled: false }),
    );
    await waitFor(() => expect(box.checked).toBe(false));
  });

  it("disables the checkbox while autostart_set is pending", async () => {
    let finish: (v: boolean) => void = () => undefined;
    invokeMock.mockResolvedValueOnce(true).mockImplementationOnce(
      () =>
        new Promise<boolean>((r) => {
          finish = r;
        }),
    );
    render(<StartupPanel />);
    const box = (await screen.findByRole("checkbox")) as HTMLInputElement;
    await waitFor(() => expect(box.checked).toBe(true));
    fireEvent.click(box);
    await waitFor(() => expect(box.disabled).toBe(true));
    finish(false);
    await waitFor(() => expect(box.disabled).toBe(false));
  });

  it("shows the error when the command rejects", async () => {
    invokeMock.mockRejectedValueOnce("login item unavailable");
    render(<StartupPanel />);
    expect(await screen.findByText(/login item unavailable/)).toBeTruthy();
  });
});

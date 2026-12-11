import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => undefined),
}));

import {
  lossLine,
  RollbackSection,
  type RollbackView,
} from "../../../src/pages/settings/RollbackSection";
import { type DesktopUpdateView, UpdatesPanel } from "../../../src/pages/settings/UpdatesPanel";

const NONE: RollbackView = {
  offer: null,
  refused: null,
  ready: null,
  preparing: false,
  rollingBack: false,
  suggested: false,
  rolledBack: null,
};
const RESTORE = {
  previousVersion: "12.5.0",
  index: { kind: "restore" as const, backup: "b.db.gz", recordedAt: "2026-12-10T10:00:00Z" },
};

function section(view: RollbackView, over: { disabled?: boolean } = {}) {
  const onError = vi.fn<(m: string) => void>();
  const onChanged = vi.fn<() => void>();
  render(
    <RollbackSection
      view={view}
      currentVersion="12.6.0"
      disabled={over.disabled ?? false}
      onError={onError}
      onChanged={onChanged}
    />,
  );
  return { onError, onChanged };
}

beforeEach(() => {
  invokeMock.mockReset();
});

describe("RollbackSection", () => {
  it("shows nothing when there is nothing to roll back", () => {
    section(NONE);
    expect(screen.getByTestId("rollback-section").textContent).toBe("");
  });

  it("says why when the shell suggested the rollback", () => {
    section({ ...NONE, offer: RESTORE, suggested: true });
    expect(screen.getByTestId("rollback-suggested").textContent).toBe(
      "Nimbus 12.6.0's gateway failed to start twice since the update. Rolling back returns to Nimbus 12.5.0.",
    );
  });

  it("gives no reason when the owner asked for the rollback", () => {
    section({ ...NONE, offer: RESTORE });
    expect(screen.queryByTestId("rollback-suggested")).toBeNull();
    section({ ...NONE, suggested: true });
    expect(screen.queryByTestId("rollback-suggested")).toBeNull();
  });

  it("says why a rollback is not possible", () => {
    section({ ...NONE, refused: "the index backup cannot be used: it has been removed" });
    expect(
      screen.getByText(/Rolling back is not possible: the index backup cannot be used/),
    ).toBeTruthy();
  });

  it("downloads first, and changes nothing until the owner confirms", async () => {
    invokeMock.mockResolvedValueOnce("12.5.0");
    const { onChanged } = section({ ...NONE, offer: RESTORE });
    fireEvent.click(screen.getByRole("button", { name: "Roll back to 12.5.0…" }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("desktop_rollback_prepare", undefined),
    );
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    expect(invokeMock).not.toHaveBeenCalledWith("desktop_rollback_confirm", undefined);
  });

  it("names what happens to the index before confirming, then confirms or cancels", async () => {
    invokeMock.mockResolvedValue(undefined);
    section({ ...NONE, offer: RESTORE, ready: "12.5.0" });
    expect(
      screen.getByText(/goes back to the copy saved before this update changed it/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("desktop_rollback_cancel", undefined),
    );
    fireEvent.click(screen.getByRole("button", { name: "Roll back to 12.5.0 and restart" }));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("desktop_rollback_confirm", undefined),
    );
  });

  it("reports a failed step and lets the owner try again", async () => {
    invokeMock.mockRejectedValueOnce("Nimbus 12.5.0 is not available to install");
    const { onError } = section({ ...NONE, offer: RESTORE });
    fireEvent.click(screen.getByRole("button", { name: "Roll back to 12.5.0…" }));
    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith("Nimbus 12.5.0 is not available to install"),
    );
    expect(
      (screen.getByRole("button", { name: "Roll back to 12.5.0…" }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("waits while an update runs or a download is under way", () => {
    section({ ...NONE, offer: RESTORE }, { disabled: true });
    expect(
      (screen.getByRole("button", { name: "Roll back to 12.5.0…" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("shows a download started before the panel opened", () => {
    section({ ...NONE, offer: RESTORE, preparing: true });
    const b = screen.getByRole("button", {
      name: "Downloading Nimbus 12.5.0…",
    }) as HTMLButtonElement;
    expect(b.disabled).toBe(true);
  });

  it("shows a rollback past its stop, and offers nothing then", () => {
    section({ ...NONE, rollingBack: true, offer: RESTORE });
    expect(screen.getByText("Rolling back; Nimbus will restart…")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Roll back to 12.5.0…" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("reports a finished rollback and where the newer index is", () => {
    section({
      ...NONE,
      rolledBack: { from: "12.6.0", to: "12.5.0", at: 1, aside: "rollback-12.6.0-9" },
    });
    expect(screen.getByText(/Rolled back from 12.6.0 to 12.5.0\./)).toBeTruthy();
    expect(screen.getByText(/rollback-12.6.0-9 folder/)).toBeTruthy();
  });

  it("says what each index plan keeps", () => {
    expect(lossLine({ kind: "keep" }, "12.6.0")).toMatch(/stays as it is/);
    expect(lossLine({ kind: "fresh", recordedAt: "x" }, "12.6.0")).toMatch(
      /starts with an empty one.*The 12\.6\.0 index is kept/,
    );
  });
});

function view(over: Partial<DesktopUpdateView>): DesktopUpdateView {
  return {
    channel: "managed",
    reason: null,
    currentVersion: "12.6.0",
    available: null,
    installing: false,
    lastError: null,
    rollback: NONE,
    ...over,
  };
}

describe("UpdatesPanel with a rollback", () => {
  it("names a failed rollback as one", async () => {
    invokeMock.mockResolvedValueOnce(
      view({
        lastError: { targetVersion: "12.5.0", message: "disk full", at: 1, kind: "rollback" },
      }),
    );
    render(<UpdatesPanel />);
    expect(
      await screen.findByText(/The rollback to 12.5.0 did not happen: disk full/),
    ).toBeTruthy();
  });

  it("names a failed update as one", async () => {
    invokeMock.mockResolvedValueOnce(
      view({ lastError: { targetVersion: "12.7.0", message: "offline", at: 1 } }),
    );
    render(<UpdatesPanel />);
    expect(await screen.findByText(/The update to 12.7.0 did not install: offline/)).toBeTruthy();
  });

  it("does not show a rollback download as an update install", async () => {
    invokeMock.mockResolvedValueOnce(
      view({ installing: false, rollback: { ...NONE, offer: RESTORE, preparing: true } }),
    );
    render(<UpdatesPanel />);
    expect(await screen.findByRole("button", { name: "Downloading Nimbus 12.5.0…" })).toBeTruthy();
    expect(screen.queryByText(/Installing the update/)).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Check for updates" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("gives the package manager's way back for a .deb", async () => {
    invokeMock.mockResolvedValueOnce(view({ channel: "apt" }));
    render(<UpdatesPanel />);
    expect(await screen.findByText("sudo apt install nimbus=<version>")).toBeTruthy();
  });
});

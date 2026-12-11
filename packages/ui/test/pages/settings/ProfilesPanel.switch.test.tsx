import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/ipc/client");

import { profileListMock, profileSwitchMock } from "../../../src/ipc/__mocks__/client";
import { ProfilesPanel } from "../../../src/pages/settings/ProfilesPanel";
import { useNimbusStore } from "../../../src/store";
import type { ProfileSwitchNotice } from "../../../src/store/slices/profile";

/**
 * Phase 9 slice 5b (B1 S4-F8): the panel says what the shell did with the switch — the
 * `profile://switched` outcome RootLayout records in the store — and survives the restart.
 */

const LIST = { profiles: [{ name: "default" }, { name: "work" }], active: "default" };

function renderPanel() {
  return render(
    <MemoryRouter>
      <ProfilesPanel />
    </MemoryRouter>,
  );
}

/** A switch whose RPC lets the shell's event land first (the gateway notifies, then answers). */
async function switchToWorkWith(notice: ProfileSwitchNotice | null, reply: "ok" | "lost") {
  profileSwitchMock.mockImplementationOnce(async () => {
    if (notice !== null) useNimbusStore.getState().setSwitchNotice(notice);
    if (reply === "lost") throw new Error("ERR_GATEWAY_OFFLINE");
    return { active: "work" };
  });
  renderPanel();
  await screen.findByText("work");
  await userEvent.click(screen.getByRole("button", { name: "Switch to work" }));
  await waitFor(() => expect(profileSwitchMock).toHaveBeenCalledWith("work"));
}

beforeEach(() => {
  profileListMock.mockReset();
  profileSwitchMock.mockReset();
  profileListMock.mockResolvedValue(LIST);
  useNimbusStore.setState({
    active: null,
    profiles: [],
    actionInFlight: false,
    connectionState: "connected",
    switchNotice: null,
  });
});

describe("ProfilesPanel — the shell's restart", () => {
  it("says the gateway is restarting, and does not re-read the list from a gateway going down", async () => {
    await switchToWorkWith({ name: "work", restart: "now" }, "ok");
    expect(await screen.findByTestId("profile-switch-notice")).toHaveTextContent(
      'Restarting the gateway with profile "work"…',
    );
    expect(profileListMock).toHaveBeenCalledTimes(1);
  });

  it("a reply lost to the restart is not an error", async () => {
    await switchToWorkWith({ name: "work", restart: "now" }, "lost");
    expect(await screen.findByTestId("profile-switch-notice")).toBeInTheDocument();
    expect(screen.queryByText(/Failed to switch profile/)).toBeNull();
  });

  it("a failed switch the shell never confirmed is shown", async () => {
    await switchToWorkWith(null, "lost");
    expect(
      await screen.findByText(/Failed to switch profile: ERR_GATEWAY_OFFLINE/),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("profile-switch-notice")).toBeNull();
  });

  it("says the restart waits for the pending approvals", async () => {
    await switchToWorkWith({ name: "work", restart: "afterApprovals" }, "ok");
    expect(await screen.findByTestId("profile-switch-notice")).toHaveTextContent(
      'The gateway restarts with profile "work" once the pending approvals are answered.',
    );
  });

  it("for a gateway the app does not run, gives the manual restart", async () => {
    await switchToWorkWith({ name: "work", restart: "manual" }, "ok");
    expect(await screen.findByTestId("profile-switch-notice")).toHaveTextContent(
      /Restart the Gateway for it to take effect \(nimbus stop && nimbus start\)/,
    );
  });

  it("shows a switch made elsewhere (the CLI) once the page opens", async () => {
    useNimbusStore.setState({ switchNotice: { name: "work", restart: "afterApprovals" } });
    renderPanel();
    expect(await screen.findByTestId("profile-switch-notice")).toHaveTextContent("work");
  });

  it("re-reads the list when the gateway comes back", async () => {
    renderPanel();
    await waitFor(() => expect(profileListMock).toHaveBeenCalledTimes(1));
    act(() => useNimbusStore.setState({ connectionState: "disconnected" }));
    act(() => useNimbusStore.setState({ connectionState: "connected" }));
    await waitFor(() => expect(profileListMock).toHaveBeenCalledTimes(2));
  });
});

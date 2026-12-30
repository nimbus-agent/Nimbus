import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/ipc/client");

import {
  callMock,
  extensionDisableMock,
  extensionEnableMock,
  extensionRemoveMock,
} from "../../src/ipc/__mocks__/client";
import { Marketplace } from "../../src/pages/Marketplace";
import { useNimbusStore } from "../../src/store";
import { answerDialog } from "../helpers/confirm-dialog";

const EXT_1 = {
  id: "nimbus-git",
  version: "1.2.3",
  enabled: 1,
};

const EXT_2 = {
  id: "nimbus-slack",
  version: "0.9.0",
  enabled: 0,
  installPath: "/extensions/nimbus-slack",
  manifestHash: "def",
};

function stubExtensionList(rows: unknown[]) {
  callMock.mockImplementation(async (method: string) => {
    if (method === "extension.list") return { extensions: rows };
    throw new Error(`unexpected method: ${method}`);
  });
}

function renderPage() {
  return render(
    <MemoryRouter>
      <Marketplace />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  callMock.mockReset();
  extensionEnableMock.mockReset();
  extensionDisableMock.mockReset();
  extensionRemoveMock.mockReset();
  useNimbusStore.setState({ connectionState: "connected" });
});

describe("Marketplace page", () => {
  it("renders extension IDs and versions", async () => {
    stubExtensionList([EXT_1, EXT_2]);
    renderPage();
    await waitFor(() => {
      expect(screen.getByText("nimbus-git")).toBeInTheDocument();
      expect(screen.getByText("nimbus-slack")).toBeInTheDocument();
    });
    expect(screen.getByText("1.2.3")).toBeInTheDocument();
    expect(screen.getByText("0.9.0")).toBeInTheDocument();
  });

  it("marks an orphaned dependency row and no other", async () => {
    stubExtensionList([{ ...EXT_1, orphaned: true }, EXT_2]);
    renderPage();
    expect(await screen.findByText("nimbus-git")).toBeInTheDocument();
    const markers = screen.getAllByTestId("orphaned-marker");
    expect(markers).toHaveLength(1);
    expect(markers[0]).toHaveTextContent("installed only as a dependency; nothing needs it now");
    expect(markers[0]?.closest("tr")).toHaveTextContent("nimbus-git");
  });

  it("shows no marker when the gateway sends no orphaned field", async () => {
    stubExtensionList([EXT_1, EXT_2]);
    renderPage();
    expect(await screen.findByText("nimbus-git")).toBeInTheDocument();
    expect(screen.queryByTestId("orphaned-marker")).toBeNull();
  });

  it("enabled checkbox reflects the extension state", async () => {
    stubExtensionList([EXT_1, EXT_2]);
    renderPage();
    expect(await screen.findByText("nimbus-git")).toBeInTheDocument();
    expect(screen.getByLabelText("nimbus-git enabled")).toBeChecked();
    expect(screen.getByLabelText("nimbus-slack enabled")).not.toBeChecked();
  });

  it("toggling an enabled extension calls extensionDisable", async () => {
    extensionDisableMock.mockResolvedValue({ ok: true });
    let listCallCount = 0;
    callMock.mockImplementation(async (method: string) => {
      if (method === "extension.checkForUpdates") return [];
      if (method === "extension.list") {
        listCallCount += 1;
        return listCallCount === 1
          ? { extensions: [EXT_1] }
          : { extensions: [{ ...EXT_1, enabled: 0 }] };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    renderPage();
    expect(await screen.findByLabelText("nimbus-git enabled")).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText("nimbus-git enabled"));
    expect(extensionDisableMock).toHaveBeenCalledWith("nimbus-git");
  });

  it("toggling a disabled extension calls extensionEnable", async () => {
    extensionEnableMock.mockResolvedValue({ ok: true });
    let listCallCount = 0;
    callMock.mockImplementation(async (method: string) => {
      if (method === "extension.checkForUpdates") return [];
      if (method === "extension.list") {
        listCallCount += 1;
        return listCallCount === 1
          ? { extensions: [EXT_2] }
          : { extensions: [{ ...EXT_2, enabled: 1 }] };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    renderPage();
    expect(await screen.findByLabelText("nimbus-slack enabled")).toBeInTheDocument();
    await userEvent.click(screen.getByLabelText("nimbus-slack enabled"));
    expect(extensionEnableMock).toHaveBeenCalledWith("nimbus-slack");
  });

  it("calls extensionRemove after confirm", async () => {
    extensionRemoveMock.mockResolvedValue({ ok: true });
    let listCallCount = 0;
    callMock.mockImplementation(async (method: string) => {
      if (method === "extension.checkForUpdates") return [];
      if (method === "extension.list") {
        listCallCount += 1;
        return listCallCount === 1 ? { extensions: [EXT_1] } : { extensions: [] };
      }
      throw new Error(`unexpected method: ${method}`);
    });
    renderPage();
    expect(await screen.findByText("nimbus-git")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /remove extension nimbus-git/i }));
    expect(extensionRemoveMock).not.toHaveBeenCalled();
    await answerDialog('Remove extension "nimbus-git"?', "Remove");
    expect(extensionRemoveMock).toHaveBeenCalledWith("nimbus-git");
  });

  it("names the orphaned dependencies the gateway reports after a remove", async () => {
    extensionRemoveMock.mockResolvedValue({ ok: true, orphanedDependencies: ["dep.a", "dep.b"] });
    stubExtensionList([EXT_1]);
    renderPage();
    await userEvent.click(
      await screen.findByRole("button", { name: /remove extension nimbus-git/i }),
    );
    await answerDialog('Remove extension "nimbus-git"?', "Remove");
    expect(await screen.findByTestId("orphan-notice")).toHaveTextContent(
      "Also installed only for nimbus-git: dep.a, dep.b. Remove them from the CLI with nimbus extension remove <id>.",
    );
  });

  async function showNotice(rows: unknown[]) {
    extensionRemoveMock.mockResolvedValue({ ok: true, orphanedDependencies: ["dep.a"] });
    stubExtensionList(rows);
    renderPage();
    await userEvent.click(
      await screen.findByRole("button", { name: /remove extension nimbus-git/i }),
    );
    await answerDialog('Remove extension "nimbus-git"?', "Remove");
    expect(await screen.findByTestId("orphan-notice")).toBeInTheDocument();
  }

  it("the orphan notice can be dismissed", async () => {
    await showNotice([EXT_1]);
    await userEvent.click(screen.getByRole("button", { name: /dismiss notice/i }));
    expect(screen.queryByTestId("orphan-notice")).toBeNull();
  });

  it("the next enable or disable clears the orphan notice", async () => {
    extensionEnableMock.mockResolvedValue({ ok: true });
    await showNotice([EXT_1, EXT_2]);
    await userEvent.click(screen.getByLabelText("nimbus-slack enabled"));
    expect(extensionEnableMock).toHaveBeenCalledWith("nimbus-slack");
    expect(screen.queryByTestId("orphan-notice")).toBeNull();
  });

  it("the next remove clears the orphan notice before it answers", async () => {
    await showNotice([EXT_1, EXT_2]);
    let answer: (v: unknown) => void = () => {};
    extensionRemoveMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    await userEvent.click(screen.getByRole("button", { name: /remove extension nimbus-slack/i }));
    await answerDialog('Remove extension "nimbus-slack"?', "Remove");
    await waitFor(() => expect(extensionRemoveMock).toHaveBeenCalledWith("nimbus-slack"));
    expect(screen.queryByTestId("orphan-notice")).toBeNull();
    await act(async () => {
      answer({ ok: true });
    });
    await waitFor(() => expect(screen.getByLabelText("nimbus-slack enabled")).toBeEnabled());
  });

  it("shows no notice when an older gateway sends no orphanedDependencies", async () => {
    extensionRemoveMock.mockResolvedValue({ ok: true });
    stubExtensionList([EXT_1]);
    renderPage();
    await userEvent.click(
      await screen.findByRole("button", { name: /remove extension nimbus-git/i }),
    );
    await answerDialog('Remove extension "nimbus-git"?', "Remove");
    await waitFor(() => expect(extensionRemoveMock).toHaveBeenCalled());
    expect(screen.queryByTestId("orphan-notice")).toBeNull();
  });

  it("offers no install control: installing is a terminal command (B1 chain C1)", async () => {
    stubExtensionList([]);
    renderPage();
    await waitFor(() => expect(callMock).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /install/i })).toBeNull();
    expect(screen.getByTestId("install-hint")).toHaveTextContent("nimbus extension install <path>");
    expect(callMock.mock.calls.map((c) => c[0])).not.toContain("extension.install");
  });

  it("does not remove anything when the confirmation is declined", async () => {
    stubExtensionList([EXT_1]);
    renderPage();
    expect(await screen.findByText("nimbus-git")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /remove extension nimbus-git/i }));
    await answerDialog('Remove extension "nimbus-git"?', "Cancel");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(extensionRemoveMock).not.toHaveBeenCalled();
  });

  it.each([
    ["Disable", EXT_1, extensionDisableMock],
    ["Enable", EXT_2, extensionEnableMock],
  ])("says why an %s failed, until the next action", async (action, ext, mock) => {
    mock.mockRejectedValueOnce(new Error("not approved yet"));
    mock.mockResolvedValue({ ok: true });
    stubExtensionList([ext]);
    renderPage();
    await userEvent.click(await screen.findByLabelText(`${ext.id} enabled`));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      `${action} of ${ext.id} failed: not approved yet`,
    );
    expect(screen.getByLabelText(`${ext.id} enabled`)).toBeEnabled();
    await userEvent.click(screen.getByLabelText(`${ext.id} enabled`));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("says why a remove was refused", async () => {
    extensionRemoveMock.mockRejectedValue(new Error("nimbus-slack depends on it"));
    stubExtensionList([EXT_1]);
    renderPage();
    await userEvent.click(
      await screen.findByRole("button", { name: /remove extension nimbus-git/i }),
    );
    await answerDialog('Remove extension "nimbus-git"?', "Remove");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Remove of nimbus-git failed: nimbus-slack depends on it",
    );
    expect(screen.getByLabelText("nimbus-git enabled")).toBeEnabled();
  });

  it("ignores a second toggle while the first is still in flight", async () => {
    let release: (v: unknown) => void = () => undefined;
    extensionDisableMock.mockImplementation(
      () =>
        new Promise((r) => {
          release = r;
        }),
    );
    stubExtensionList([EXT_1]);
    renderPage();
    const box = await screen.findByLabelText("nimbus-git enabled");
    await userEvent.click(box);
    await userEvent.click(box);
    expect(extensionDisableMock).toHaveBeenCalledTimes(1);
    release({ ok: true });
  });

  it("shows error state when extension.list fails", async () => {
    callMock.mockRejectedValue(new Error("socket closed"));
    renderPage();
    expect(await screen.findByText(/socket closed/)).toBeInTheDocument();
  });

  it("sandbox badge displays 'Process isolation' for every extension", async () => {
    stubExtensionList([EXT_1, EXT_2]);
    renderPage();
    expect(await screen.findByText("nimbus-git")).toBeInTheDocument();
    const badges = screen.getAllByTestId("sandbox-badge");
    expect(badges).toHaveLength(2);
    for (const badge of badges) {
      expect(badge).toHaveTextContent("Process isolation");
    }
  });

  it("the registry search is disabled when offline", () => {
    useNimbusStore.setState({ connectionState: "disconnected" });
    callMock.mockResolvedValue({ extensions: [] });
    renderPage();
    expect(screen.getByRole("button", { name: "Search" })).toBeDisabled();
  });
});

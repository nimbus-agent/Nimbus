import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ImportWizard } from "../../../../src/components/settings/data/ImportWizard";
import { dataImportMock, pickImportBundleMock } from "../../../../src/ipc/__mocks__/client";
import { JsonRpcError } from "../../../../src/ipc/types";
import { useNimbusStore } from "../../../../src/store";

vi.mock("../../../../src/ipc/client");

const navigateMock = vi.fn<(to: string) => void>();
vi.mock("react-router", async () => {
  const actual = await vi.importActual<typeof import("react-router")>("react-router");
  return { ...actual, useNavigate: () => navigateMock };
});

function resetStore() {
  useNimbusStore.setState({
    importFlow: { status: "idle" },
    setImportFlow: (patch: Record<string, unknown>) =>
      useNimbusStore.setState((s) => ({
        importFlow: { ...s.importFlow, ...patch },
      })),
    setImportProgress: (progress: unknown) =>
      useNimbusStore.setState(
        (s) =>
          ({
            importFlow: { ...s.importFlow, progress },
          }) as never,
      ),
  } as never);
}

async function toConfirmStep(
  user: ReturnType<typeof userEvent.setup>,
  method: "passphrase" | "recoverySeed" = "passphrase",
) {
  pickImportBundleMock.mockResolvedValue({ token: "t".repeat(64), name: "nimbus.tar.gz" });
  render(<ImportWizard onClose={() => {}} />);
  await user.click(screen.getByRole("button", { name: /Choose file/ }));
  if (method === "recoverySeed") {
    await user.click(screen.getByRole("radio", { name: /Recovery seed/ }));
    const inputs = screen.getAllByRole("textbox");
    for (let i = 0; i < 24; i++) {
      await user.type(inputs[i] as HTMLElement, "abandon");
    }
  } else {
    await user.type(screen.getByPlaceholderText(/Passphrase/), "demo-passphrase");
  }
  await user.click(screen.getByRole("button", { name: "Next" }));
}

describe("ImportWizard — happy path + reload", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStore();
  });

  it("shows oauthEntriesFlagged copy when > 0 and reloads only when asked", async () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    vi.stubGlobal("location", { ...globalThis.location, reload });
    dataImportMock.mockResolvedValue({ credentialsRestored: 4, oauthEntriesFlagged: 2 });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    pickImportBundleMock.mockResolvedValue({ token: "t".repeat(64), name: "nimbus.tar.gz" });
    render(<ImportWizard onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: /Choose file/ }));
    await vi.waitFor(() => {
      expect(screen.getByPlaceholderText(/Passphrase/)).toBeInTheDocument();
    });
    await user.type(screen.getByPlaceholderText(/Passphrase/), "demo-passphrase");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await vi.waitFor(() => {
      expect(screen.getByPlaceholderText("replace my data")).toBeInTheDocument();
    });
    await user.type(screen.getByPlaceholderText("replace my data"), "replace my data");
    await user.click(screen.getByRole("button", { name: /Replace my data/ }));
    await vi.waitFor(() => {
      expect(screen.getByText(/Restore complete/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/2 OAuth connectors need re-authorization/i)).toBeInTheDocument();
    expect(screen.getByText("nimbus.<profile>.toml")).toBeInTheDocument();
    vi.advanceTimersByTime(60_000);
    expect(reload).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Reload Nimbus" }));
    expect(reload).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});

// v12.7.3 smoke pass: a backup now carries the index, which the gateway swaps in at its next start.
describe("ImportWizard — the backup's index", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStore();
    vi.stubGlobal("location", { ...globalThis.location, reload: vi.fn() });
  });

  async function importWith(result: Record<string, unknown>) {
    dataImportMock.mockResolvedValue({ credentialsRestored: 1, oauthEntriesFlagged: 0, ...result });
    pickImportBundleMock.mockResolvedValue({ token: "t".repeat(64), name: "nimbus.tar.gz" });
    const user = userEvent.setup();
    render(<ImportWizard onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: /Choose file/ }));
    await user.type(await screen.findByPlaceholderText(/Passphrase/), "demo-passphrase");
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.type(await screen.findByPlaceholderText("replace my data"), "replace my data");
    await user.click(screen.getByRole("button", { name: /Replace my data/ }));
    await screen.findByText(/Restore complete/i);
  }

  it("says the gateway is restarting when the shell restarted it", async () => {
    await importWith({ indexRestorePending: true, gatewayRestart: "restarting" });
    expect(
      screen.getByText(/gateway is restarting to load the backup's index/),
    ).toBeInTheDocument();
  });

  it("tells the owner to restart when the shell could not", async () => {
    await importWith({ indexRestorePending: true, gatewayRestart: "manual" });
    expect(screen.getByText(/Quit Nimbus from the tray and open it again/)).toBeInTheDocument();
  });

  it("says nothing about the index for a backup without one", async () => {
    await importWith({});
    expect(screen.queryByText(/backup's index/)).toBeNull();
  });
});

describe("ImportWizard — error paths", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStore();
  });

  it("-32010 archive_newer → terminal dialog with 'Update Nimbus' copy + Go-to-Updates deep link", async () => {
    dataImportMock.mockRejectedValue(
      new JsonRpcError({
        code: -32010,
        message: "version mismatch",
        data: {
          kind: "version_incompatible",
          archiveSchemaVersion: 99,
          currentSchemaVersion: 17,
          relation: "archive_newer",
        },
      }),
    );
    const user = userEvent.setup();
    await toConfirmStep(user, "passphrase");
    await user.type(screen.getByPlaceholderText("replace my data"), "replace my data");
    await user.click(screen.getByRole("button", { name: /Replace my data/ }));
    await vi.waitFor(() => {
      expect(screen.getByText(/newer Nimbus/i)).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /Retry/ })).not.toBeInTheDocument();
    const goBtn = screen.getByRole("button", { name: /Go to Updates/ });
    await user.click(goBtn);
    expect(navigateMock).toHaveBeenCalledWith("/settings/updates");
  });

  it("-32010 archive_older_unsupported → no Go-to-Updates button", async () => {
    dataImportMock.mockRejectedValue(
      new JsonRpcError({
        code: -32010,
        message: "version mismatch",
        data: {
          kind: "version_incompatible",
          archiveSchemaVersion: 1,
          currentSchemaVersion: 17,
          relation: "archive_older_unsupported",
        },
      }),
    );
    const user = userEvent.setup();
    await toConfirmStep(user, "passphrase");
    await user.type(screen.getByPlaceholderText("replace my data"), "replace my data");
    await user.click(screen.getByRole("button", { name: /Replace my data/ }));
    await vi.waitFor(() => {
      expect(screen.getByText(/older, unsupported Nimbus/i)).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /Go to Updates/ })).not.toBeInTheDocument();
  });

  it("-32002 decryption_failed shows retryable inline error", async () => {
    dataImportMock.mockRejectedValue(
      new JsonRpcError({ code: -32002, message: "decryption failed" }),
    );
    const user = userEvent.setup();
    await toConfirmStep(user, "passphrase");
    await user.type(screen.getByPlaceholderText("replace my data"), "replace my data");
    await user.click(screen.getByRole("button", { name: /Replace my data/ }));
    await vi.waitFor(() => {
      expect(screen.getByText(/Could not decrypt with that passphrase/i)).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: /Retry/ })).toBeInTheDocument();
  });
});

describe("ImportWizard — typed confirmation gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStore();
  });

  it("blocks Replace when the phrase is wrong, enables when exact", async () => {
    const user = userEvent.setup();
    await toConfirmStep(user, "passphrase");
    const btn = screen.getByRole("button", { name: /Replace my data/ });
    expect(btn).toBeDisabled();
    await user.type(screen.getByPlaceholderText("replace my data"), "wrong phrase");
    expect(btn).toBeDisabled();
    await user.clear(screen.getByPlaceholderText("replace my data"));
    await user.type(screen.getByPlaceholderText("replace my data"), "replace my data");
    expect(btn).not.toBeDisabled();
  });
});

describe("ImportWizard — recovery seed auth method", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStore();
  });

  it("accepts a 24-word recovery seed and submits import", async () => {
    dataImportMock.mockResolvedValue({ credentialsRestored: 1, oauthEntriesFlagged: 0 });
    const user = userEvent.setup();
    await toConfirmStep(user, "recoverySeed");
    await user.type(screen.getByPlaceholderText("replace my data"), "replace my data");
    await user.click(screen.getByRole("button", { name: /Replace my data/ }));
    await vi.waitFor(() => {
      expect(screen.getByText(/Restore complete/i)).toBeInTheDocument();
    });
    expect(dataImportMock).toHaveBeenCalledWith(
      expect.objectContaining({ recoverySeed: expect.stringContaining("abandon") }),
    );
  });

  it("-32002 with recoverySeed shows seed-specific error copy", async () => {
    dataImportMock.mockRejectedValue(
      new JsonRpcError({ code: -32002, message: "decryption failed" }),
    );
    const user = userEvent.setup();
    await toConfirmStep(user, "recoverySeed");
    await user.type(screen.getByPlaceholderText("replace my data"), "replace my data");
    await user.click(screen.getByRole("button", { name: /Replace my data/ }));
    await vi.waitFor(() => {
      expect(screen.getByText(/Could not decrypt with that recovery seed/i)).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: /Retry/ })).toBeInTheDocument();
  });
});

import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExportWizard } from "../../../../src/components/settings/data/ExportWizard";
import { dataExportMock } from "../../../../src/ipc/__mocks__/client";
import { useNimbusStore } from "../../../../src/store";

vi.mock("../../../../src/ipc/client");

const saveMock = vi.fn<() => Promise<string | null>>();
const existsMock = vi.fn<() => Promise<boolean>>();
const writeTextMock = vi.fn<(text: string) => Promise<void>>();

vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: (...args: unknown[]) => saveMock(...(args as [])),
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
  exists: (...args: unknown[]) => existsMock(...(args as [])),
}));
vi.mock("@tauri-apps/plugin-clipboard-manager", () => ({
  writeText: (text: string) => writeTextMock(text),
  open: () => undefined,
}));

function resetStore() {
  useNimbusStore.setState({
    connectionState: "connected",
    exportFlow: { status: "idle" },
    setExportFlow: (patch: Record<string, unknown>) =>
      useNimbusStore.setState((s) => ({
        exportFlow: { ...s.exportFlow, ...patch },
      })),
    setExportProgress: (progress: unknown) =>
      useNimbusStore.setState(
        (s) =>
          ({
            exportFlow: { ...s.exportFlow, progress },
          }) as never,
      ),
  } as never);
}

type UserActions = Pick<typeof userEvent, "click" | "type">;

async function advanceToDestination(user: UserActions = userEvent): Promise<void> {
  await user.click(screen.getByRole("button", { name: "Next" }));
  await user.type(
    screen.getAllByPlaceholderText(/assphrase/)[0] as HTMLInputElement,
    "reasonably-strong-example-phrase!",
  );
  await user.type(
    screen.getAllByPlaceholderText(/Confirm/)[0] as HTMLInputElement,
    "reasonably-strong-example-phrase!",
  );
  const nextBtns = screen.getAllByRole("button", { name: "Next" });
  await user.click(nextBtns[nextBtns.length - 1] as HTMLElement);
  await user.click(screen.getByRole("button", { name: /Choose file/ }));
}

beforeEach(() => {
  vi.clearAllMocks();
  resetStore();
});

describe("ExportWizard — passphrase gate", () => {
  it("blocks Next when zxcvbn score < 3", async () => {
    render(<ExportWizard onClose={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    const input = screen.getAllByPlaceholderText(/assphrase/)[0] as HTMLInputElement;
    const confirm = screen.getAllByPlaceholderText(/Confirm/)[0] as HTMLInputElement;
    await userEvent.type(input, "password1234");
    await userEvent.type(confirm, "password1234");
    const nextBtns = screen.getAllByRole("button", { name: "Next" });
    const next = nextBtns[nextBtns.length - 1] as HTMLButtonElement;
    expect(next).toBeDisabled();
  });

  it("allows Next when zxcvbn score >= 3 and passphrase === confirm and length >= 12", async () => {
    render(<ExportWizard onClose={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    const input = screen.getAllByPlaceholderText(/assphrase/)[0] as HTMLInputElement;
    const confirm = screen.getAllByPlaceholderText(/Confirm/)[0] as HTMLInputElement;
    await userEvent.type(input, "reasonably-strong-example-phrase!");
    await userEvent.type(confirm, "reasonably-strong-example-phrase!");
    const nextBtns = screen.getAllByRole("button", { name: "Next" });
    const next = nextBtns[nextBtns.length - 1] as HTMLButtonElement;
    expect(next).not.toBeDisabled();
  });

  it("names the strength label the gate requires (score 3 is Good, not Fair)", async () => {
    render(<ExportWizard onClose={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText(/Strength must be Good or higher/)).toBeInTheDocument();
    expect(screen.queryByText(/Fair or higher/)).toBeNull();
  });

  it("says when the two passphrases differ, and stops saying it once they match", async () => {
    render(<ExportWizard onClose={() => {}} />);
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    const input = screen.getAllByPlaceholderText(/assphrase/)[0] as HTMLInputElement;
    const confirm = screen.getAllByPlaceholderText(/Confirm/)[0] as HTMLInputElement;
    await userEvent.type(input, "reasonably-strong-example-phrase!");
    expect(screen.queryByRole("alert")).toBeNull();
    await userEvent.type(confirm, "reasonably-strong-example-phrase?");
    expect(screen.getByRole("alert")).toHaveTextContent("The passphrases do not match.");
    await userEvent.clear(confirm);
    await userEvent.type(confirm, "reasonably-strong-example-phrase!");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("ExportWizard — destination + overwrite", () => {
  it("save dialog is called with a YYYY-MM-DD default filename", async () => {
    saveMock.mockResolvedValue(null);
    render(<ExportWizard onClose={() => {}} />);
    await advanceToDestination();
    expect(saveMock).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPath: expect.stringMatching(/^nimbus-backup-\d{4}-\d{2}-\d{2}\.tar\.gz$/),
      }),
    );
  });

  it("shows overwrite sub-step when exists() returns true", async () => {
    saveMock.mockResolvedValue("/mock-output/existing.tar.gz");
    existsMock.mockResolvedValue(true);
    const onClose = vi.fn();
    render(<ExportWizard onClose={onClose} />);
    await advanceToDestination();
    await vi.waitFor(() => {
      expect(screen.getByText(/already exists/i)).toBeInTheDocument();
    });
    // Escape is the step's Cancel: back to the destination, with the wizard still open.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByText(/already exists/i)).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(dataExportMock).not.toHaveBeenCalled();
  });
});

describe("ExportWizard — progress bar", () => {
  it("renders the indeterminate bar when totalBytes is undefined", async () => {
    useNimbusStore.setState({
      exportFlow: {
        status: "running",
        progress: { stage: "packing", bytesWritten: 100, totalBytes: undefined },
      },
    });
    dataExportMock.mockImplementation(() => new Promise(() => {}));
    saveMock.mockResolvedValue("/mock-output/nimbus.tar.gz");
    existsMock.mockResolvedValue(false);
    render(<ExportWizard onClose={() => {}} />);
    await advanceToDestination();
    await vi.waitFor(() => {
      expect(screen.getByTestId("export-progress-indeterminate")).toBeInTheDocument();
    });
  });

  it("renders the determinate bar when totalBytes is present", async () => {
    useNimbusStore.setState({
      exportFlow: {
        status: "running",
        progress: { stage: "packing", bytesWritten: 50, totalBytes: 100 },
      },
    });
    dataExportMock.mockImplementation(() => new Promise(() => {}));
    saveMock.mockResolvedValue("/mock-output/nimbus.tar.gz");
    existsMock.mockResolvedValue(false);
    render(<ExportWizard onClose={() => {}} />);
    await advanceToDestination();
    await vi.waitFor(() => {
      expect(screen.getByTestId("export-progress-bar")).toBeInTheDocument();
    });
  });
});

// v12.7.2 smoke pass: with `fs:allow-exists` missing from the capability, `exists()` rejected
// and the rejection was swallowed, so Save did nothing. A rejection now shows the error step.
describe("ExportWizard — a destination that cannot be used", () => {
  it("shows the error step when the file check rejects, and never exports", async () => {
    saveMock.mockResolvedValue("/mock-output/nimbus.tar.gz");
    existsMock.mockRejectedValue(new Error("fs.exists not allowed"));
    render(<ExportWizard onClose={() => {}} />);
    await advanceToDestination();
    expect(
      await screen.findByText(/Could not use the chosen file: fs.exists not allowed/),
    ).toBeInTheDocument();
    expect(dataExportMock).not.toHaveBeenCalled();
  });

  it("shows the error step when the save dialog itself rejects", async () => {
    saveMock.mockRejectedValue("dialog unavailable");
    render(<ExportWizard onClose={() => {}} />);
    await advanceToDestination();
    expect(
      await screen.findByText(/Could not use the chosen file: dialog unavailable/),
    ).toBeInTheDocument();
    expect(existsMock).not.toHaveBeenCalled();
  });
});

describe("ExportWizard — seed branching", () => {
  beforeEach(() => {
    saveMock.mockResolvedValue("/mock-output/nimbus.tar.gz");
    existsMock.mockResolvedValue(false);
  });

  async function stepToSeed(
    generated: boolean,
    skippedUnreadable: readonly string[] = [],
    onClose: () => void = () => {},
  ) {
    dataExportMock.mockResolvedValue({
      outputPath: "/mock-output/nimbus.tar.gz",
      recoverySeed:
        "abandon ability able about above absent absorb abstract absurd abuse access accident",
      recoverySeedGenerated: generated,
      itemsExported: 7,
      skippedUnreadable,
    });
    render(<ExportWizard onClose={onClose} />);
    await advanceToDestination();
  }

  it("first-time: shows mnemonic + 'Nimbus cannot recover' warning + gated checkbox", async () => {
    await stepToSeed(true);
    await vi.waitFor(() => {
      expect(screen.getByTestId("recovery-seed")).toBeInTheDocument();
    });
    expect(screen.getByText(/Nimbus cannot recover/i)).toBeInTheDocument();
    const done = screen.getByRole("button", { name: "Done" });
    expect(done).toBeDisabled();
    await userEvent.click(screen.getByRole("checkbox"));
    expect(done).not.toBeDisabled();
  });

  it("Escape closes the first-time step only once the seed is acknowledged", async () => {
    const onClose = vi.fn();
    await stepToSeed(true, [], onClose);
    const box = await screen.findByRole("checkbox");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(box);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("re-export: shows reminder card without mnemonic", async () => {
    await stepToSeed(false);
    await vi.waitFor(() => {
      expect(screen.queryByTestId("recovery-seed")).not.toBeInTheDocument();
    });
    expect(screen.getByText(/Your recovery seed hasn't changed/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done" })).not.toBeDisabled();
  });
});

// #2348 (macOS Vault recovery): the gateway leaves out secrets this build cannot read and names
// them in `skippedUnreadable`; the wizard must say so instead of reporting a complete backup.
describe("ExportWizard — secrets left out of the backup", () => {
  beforeEach(() => {
    saveMock.mockResolvedValue("/mock-output/nimbus.tar.gz");
    existsMock.mockResolvedValue(false);
  });

  async function finishExport(generated: boolean, skippedUnreadable: readonly string[]) {
    dataExportMock.mockResolvedValue({
      outputPath: "/mock-output/nimbus.tar.gz",
      recoverySeed: "one two three four five six seven eight nine ten eleven twelve",
      recoverySeedGenerated: generated,
      itemsExported: 4,
      skippedUnreadable,
    });
    render(<ExportWizard onClose={() => {}} />);
    await advanceToDestination();
    await screen.findByRole("button", { name: "Done" });
  }

  it("names the skipped keys and the remedy on the reminder step", async () => {
    await finishExport(false, ["github.pat", "openai.api_key"]);
    const notice = screen.getByTestId("export-skipped-unreadable");
    expect(notice).toHaveTextContent(
      "2 secrets were left out of this backup because this build of Nimbus cannot read them:",
    );
    expect(notice).toHaveTextContent("github.pat, openai.api_key");
    expect(notice).toHaveTextContent(
      "Run nimbus doctor for the command that replaces each one, then export again.",
    );
  });

  it("names a single skipped key in the singular on the first-time seed step", async () => {
    await finishExport(true, ["github.pat"]);
    expect(screen.getByTestId("recovery-seed")).toBeInTheDocument();
    expect(screen.getByTestId("export-skipped-unreadable")).toHaveTextContent(
      "1 secret was left out of this backup",
    );
  });

  it("shows nothing when no secret was skipped", async () => {
    await finishExport(false, []);
    expect(screen.getByText(/Your recovery seed hasn't changed/i)).toBeInTheDocument();
    expect(screen.queryByTestId("export-skipped-unreadable")).toBeNull();
  });
});

describe("ExportWizard — clipboard countdown and unmount scrubs", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    saveMock.mockResolvedValue("/mock-output/nimbus.tar.gz");
    existsMock.mockResolvedValue(false);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("countdown fires writeText('') after 30 s", async () => {
    dataExportMock.mockResolvedValue({
      outputPath: "/mock-output/nimbus.tar.gz",
      recoverySeed: "one two three four five six seven eight nine ten eleven twelve",
      recoverySeedGenerated: true,
      itemsExported: 1,
      skippedUnreadable: [],
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    render(<ExportWizard onClose={() => {}} />);
    await advanceToDestination(user);
    await vi.waitFor(() => {
      expect(screen.getByTestId("recovery-seed")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeTextMock).toHaveBeenCalledWith(
      "one two three four five six seven eight nine ten eleven twelve",
    );
    vi.advanceTimersByTime(30_000);
    expect(writeTextMock).toHaveBeenCalledWith("");
  });

  it("unmounting during active countdown clears clipboard immediately", async () => {
    dataExportMock.mockResolvedValue({
      outputPath: "/mock-output/nimbus.tar.gz",
      recoverySeed: "one two three four five six seven eight nine ten eleven twelve",
      recoverySeedGenerated: true,
      itemsExported: 1,
      skippedUnreadable: [],
    });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const { unmount } = render(<ExportWizard onClose={() => {}} />);
    await advanceToDestination(user);
    await vi.waitFor(() => {
      expect(screen.getByTestId("recovery-seed")).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Copy" }));
    writeTextMock.mockClear();
    unmount();
    expect(writeTextMock).toHaveBeenCalledWith("");
  });
});

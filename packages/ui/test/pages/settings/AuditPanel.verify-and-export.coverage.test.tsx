import { save } from "@tauri-apps/plugin-dialog";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  auditExportMock,
  auditGetSummaryMock,
  auditVerifyMock,
  callMock,
} from "../../../src/ipc/__mocks__/client";
import { useNimbusStore } from "../../../src/store";
import {
  DEFAULT_FILTER,
  renderWithRows,
  SAMPLE_ROWS,
  T_MID,
  T_OLD,
} from "./AuditPanel.coverage.test-helpers";

const { listeners } = vi.hoisted(() => ({
  listeners: new Map<string, Array<(payload: unknown) => void>>(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, handler: (e: { payload: unknown }) => void) => {
    const cb = (payload: unknown) => handler({ payload });
    listeners.set(event, [...(listeners.get(event) ?? []), cb]);
    return () => {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((f) => f !== cb),
      );
    };
  }),
}));
vi.mock("../../../src/ipc/client");
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: vi.fn() }));
vi.mock("@tauri-apps/plugin-fs", () => ({ writeTextFile: vi.fn() }));

const saveMock = vi.mocked(save);
const writeTextFileMock = vi.mocked(writeTextFile);

beforeEach(() => {
  listeners.clear();
  callMock.mockReset();
  auditGetSummaryMock.mockReset();
  auditVerifyMock.mockReset();
  auditExportMock.mockReset();
  saveMock.mockReset();
  writeTextFileMock.mockReset();
  useNimbusStore.setState({
    connectionState: "connected",
    auditFilter: DEFAULT_FILTER,
    auditSummary: null,
    auditActionInFlight: false,
  });
  callMock.mockImplementation(async (method: string) => {
    if (method === "audit.list") return SAMPLE_ROWS;
    return [];
  });
  auditGetSummaryMock.mockResolvedValue({
    byOutcome: { approved: 1, rejected: 1, not_required: 1 },
    byService: { github: 1, data: 1, startup: 1 },
    total: 3,
  });
});

afterEach(() => {
  // Unmount before resetting the store: this hook runs before RTL's own auto-cleanup, and a
  // store write to a still-mounted panel re-renders it outside act().
  cleanup();
  useNimbusStore.setState({
    auditFilter: DEFAULT_FILTER,
    auditSummary: null,
    auditActionInFlight: false,
  });
});

describe("AuditPanel — verify", () => {
  it("shows an info toast and disables both actions while verifying", async () => {
    let resolveVerify: (v: unknown) => void = () => {};
    auditVerifyMock.mockReturnValueOnce(
      new Promise((r) => {
        resolveVerify = r;
      }),
    );
    await renderWithRows(3);
    fireEvent.click(screen.getByRole("button", { name: "Verify chain" }));
    // The panel always re-verifies the whole chain, never just the tail.
    expect(auditVerifyMock).toHaveBeenCalledWith(true);

    const toastText = await screen.findByText("Verifying audit chain…");
    expect(toastText.closest('[role="status"]')?.className).toContain("bg-blue-700");
    expect(screen.getByRole("button", { name: "Verify chain" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Export…" })).toBeDisabled();

    await act(async () => {
      resolveVerify({ ok: true, verifiedRows: 3, lastVerifiedId: 3 });
    });
    const done = await screen.findByText("Chain verified — 3 rows through id 3.");
    expect(done.closest('[role="status"]')?.className).toContain("bg-green-700");
    expect(screen.getByRole("button", { name: "Verify chain" })).not.toBeDisabled();
  });

  it("reports a broken chain in red with the first break id and the gateway's reason", async () => {
    auditVerifyMock.mockResolvedValueOnce({
      ok: false,
      verifiedRows: 6,
      lastVerifiedId: 6,
      firstBreakAtId: 7,
      reason: "row_hash mismatch",
    });
    await renderWithRows(3);
    fireEvent.click(screen.getByRole("button", { name: "Verify chain" }));
    const toast = await screen.findByText(/Chain BROKEN at id 7/);
    expect(toast.textContent).toBe("Chain BROKEN at id 7: row_hash mismatch");
    expect(toast.closest('[role="status"]')?.className).toContain("bg-red-700");
  });

  it("explains an entry without a checksum instead of naming an unknown break", async () => {
    auditVerifyMock.mockResolvedValueOnce({
      ok: false,
      verifiedRows: 480,
      lastVerifiedId: 481,
      gaps: [236],
      reason: "row 236 was written by db repair without a checksum",
    });
    await renderWithRows(3);
    fireEvent.click(screen.getByRole("button", { name: "Verify chain" }));
    const toast = await screen.findByText(/Chain NOT PROVEN: row 236 was written by db repair/);
    expect(toast.textContent).toContain("The other 480 rows are unbroken");
    expect(toast.textContent).not.toContain("unknown");
  });

  it("reports an Error rejection as a red verify-failed toast", async () => {
    auditVerifyMock.mockRejectedValueOnce(new Error("socket closed"));
    await renderWithRows(3);
    fireEvent.click(screen.getByRole("button", { name: "Verify chain" }));
    const toast = await screen.findByText("Verify failed: socket closed");
    expect(toast.closest('[role="status"]')?.className).toContain("bg-red-700");
    expect(useNimbusStore.getState().auditActionInFlight).toBe(false);
  });

  it("stringifies a non-Error rejection", async () => {
    auditVerifyMock.mockRejectedValueOnce("ERR_PLAIN");
    await renderWithRows(3);
    fireEvent.click(screen.getByRole("button", { name: "Verify chain" }));
    expect(await screen.findByText("Verify failed: ERR_PLAIN")).toBeInTheDocument();
  });

  it("dismisses the toast", async () => {
    auditVerifyMock.mockResolvedValueOnce({ ok: true, verifiedRows: 3, lastVerifiedId: 3 });
    await renderWithRows(3);
    fireEvent.click(screen.getByRole("button", { name: "Verify chain" }));
    await screen.findByText("Chain verified — 3 rows through id 3.");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("audit-toast-text")).toBeNull();
  });
});

describe("AuditPanel — export", () => {
  const EXPORT_ROWS = [
    {
      id: 2,
      actionType: "data.delete",
      hitlStatus: "rejected",
      actionJson: "{}",
      timestamp: T_MID,
      rowHash: "h2",
      prevHash: "h1",
    },
    {
      id: 1,
      actionType: "startup",
      hitlStatus: "not_required",
      actionJson: "{}",
      timestamp: T_OLD,
      rowHash: "h1",
      prevHash: "0",
    },
  ];

  it("opens the save dialog titled for the audit log with JSON and CSV choices", async () => {
    saveMock.mockResolvedValueOnce(null);
    await renderWithRows(3);
    fireEvent.click(screen.getByRole("button", { name: "Export…" }));
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
    expect(saveMock).toHaveBeenCalledWith({
      title: "Export audit log",
      defaultPath: expect.stringMatching(/^audit-\d+\.json$/),
      filters: [
        { name: "JSON", extensions: ["json"] },
        { name: "CSV", extensions: ["csv"] },
      ],
    });
  });

  it("disables both actions while the save dialog is open", async () => {
    let pick: (path: string | null) => void = () => {};
    saveMock.mockReturnValueOnce(
      new Promise<string | null>((r) => {
        pick = r;
      }),
    );
    await renderWithRows(3);
    fireEvent.click(screen.getByRole("button", { name: "Export…" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Export…" })).toBeDisabled());
    expect(screen.getByRole("button", { name: "Verify chain" })).toBeDisabled();

    await act(async () => {
      pick(null);
    });
    expect(screen.getByRole("button", { name: "Export…" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "Verify chain" })).not.toBeDisabled();
  });

  it("confirms a finished export in green with the row count and the path", async () => {
    saveMock.mockResolvedValueOnce("/mock-export/audit.json");
    auditExportMock.mockResolvedValueOnce(EXPORT_ROWS);
    writeTextFileMock.mockResolvedValueOnce(undefined);
    await renderWithRows(3);
    fireEvent.click(screen.getByRole("button", { name: "Export…" }));
    const toast = await screen.findByText("Exported 2 rows to /mock-export/audit.json");
    expect(toast.closest('[role="status"]')?.className).toContain("bg-green-700");
  });

  it("clears the previous export error as soon as the next export starts", async () => {
    saveMock
      .mockResolvedValueOnce("/mock-export/audit.json")
      .mockReturnValueOnce(new Promise<string | null>(() => {}));
    auditExportMock.mockRejectedValueOnce(new Error("export refused"));
    await renderWithRows(3);
    fireEvent.click(screen.getByRole("button", { name: "Export…" }));
    expect(await screen.findByText("Export failed: export refused")).toBeInTheDocument();

    // The second save dialog is still open, so this attempt has neither failed nor finished.
    fireEvent.click(screen.getByRole("button", { name: "Export…" }));
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(/Export failed:/)).toBeNull();
  });
});

describe("AuditPanel — export failures", () => {
  it("shows the export error and clears it on Retry", async () => {
    saveMock.mockResolvedValueOnce("/mock-export/audit.json");
    auditExportMock.mockRejectedValueOnce(new Error("export refused"));
    await renderWithRows(3);
    fireEvent.click(screen.getByRole("button", { name: "Export…" }));

    expect(await screen.findByText("Export failed: export refused")).toBeInTheDocument();
    expect(writeTextFileMock).not.toHaveBeenCalled();
    expect(useNimbusStore.getState().auditActionInFlight).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.queryByText(/Export failed:/)).toBeNull();
  });

  it("stringifies a non-Error write failure", async () => {
    saveMock.mockResolvedValueOnce("/mock-export/audit.csv");
    auditExportMock.mockResolvedValueOnce([]);
    writeTextFileMock.mockRejectedValueOnce("EACCES");
    await renderWithRows(3);
    fireEvent.click(screen.getByRole("button", { name: "Export…" }));
    expect(await screen.findByText("Export failed: EACCES")).toBeInTheDocument();
    expect(screen.queryByTestId("audit-toast-text")).toBeNull();
  });
});

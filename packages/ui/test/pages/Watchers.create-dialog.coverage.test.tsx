import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  callMock,
  watcherCreateMock,
  watcherDeleteMock,
  watcherListCandidateRelationsMock,
  watcherListHistoryMock,
  watcherPauseMock,
  watcherResumeMock,
  watcherValidateConditionMock,
} from "../../src/ipc/__mocks__/client";
import { useNimbusStore } from "../../src/store";
import {
  CANDIDATES,
  enableGraph,
  fillTargets,
  listCalls,
  openDialog,
  submit,
} from "./Watchers.coverage.test-helpers";

vi.mock("../../src/ipc/client");

beforeEach(() => {
  callMock.mockReset();
  watcherCreateMock.mockReset();
  watcherDeleteMock.mockReset();
  watcherListCandidateRelationsMock.mockReset();
  watcherListCandidateRelationsMock.mockResolvedValue({ relations: CANDIDATES });
  watcherValidateConditionMock.mockReset();
  watcherListHistoryMock.mockReset();
  watcherPauseMock.mockReset();
  watcherResumeMock.mockReset();
  useNimbusStore.setState({ connectionState: "connected" });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Watchers — create dialog fields", () => {
  it("sends the edited condition JSON, action type and action JSON verbatim", async () => {
    watcherCreateMock.mockResolvedValue({ id: "w-new" });
    await openDialog();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "  Hook  " } });
    fireEvent.change(screen.getByLabelText("Condition JSON"), {
      target: { value: '{ "filter": { "service": "pagerduty" } }' },
    });
    fireEvent.change(screen.getByLabelText("Action type"), { target: { value: "webhook" } });
    fireEvent.change(screen.getByLabelText("Action JSON"), {
      target: { value: '{"url":"https://hooks.example.test"}' },
    });
    await submit();

    expect(watcherCreateMock).toHaveBeenCalledWith({
      name: "Hook",
      conditionType: "incident_opened",
      conditionJson: '{ "filter": { "service": "pagerduty" } }',
      actionType: "webhook",
      actionJson: '{"url":"https://hooks.example.test"}',
    });
  });

  it("creates a watcher from the defaults when only a name is given", async () => {
    watcherCreateMock.mockResolvedValue({ id: "w-new" });
    await openDialog();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "Plain" } });
    await submit();
    expect(watcherCreateMock).toHaveBeenCalledWith({
      name: "Plain",
      conditionType: "incident_opened",
      conditionJson: '{ "filter": {} }',
      actionType: "notify",
      actionJson: "{}",
    });
  });

  it("keeps Create disabled for an empty or whitespace-only name", async () => {
    await openDialog();
    const create = screen.getByRole("button", { name: "Create" });
    expect(create).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "   " } });
    expect(create).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "x" } });
    expect(create).not.toBeDisabled();
  });

  it("keeps Create disabled while the graph target ID is whitespace-only", async () => {
    await openDialog();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "G" } });
    enableGraph();
    fillTargets("person", "   ");
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
  });

  it("handles the create form in place instead of letting the webview submit it", async () => {
    watcherCreateMock.mockResolvedValue({ id: "w-new" });
    const dialog = await openDialog();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "N" } });
    const form = dialog.querySelector("form");
    if (form === null) throw new Error("the create dialog has no form");
    let notPrevented = true;
    await act(async () => {
      notPrevented = fireEvent.submit(form);
    });
    expect(notPrevented).toBe(false);
    expect(watcherCreateMock).toHaveBeenCalledTimes(1);
  });

  it("shows Creating… and clears a stale error while a retry is in flight", async () => {
    let finish: (v: unknown) => void = () => {};
    watcherCreateMock
      .mockRejectedValueOnce(new Error("-32602 invalid condition"))
      .mockReturnValueOnce(
        new Promise((r) => {
          finish = r;
        }),
      );
    const dialog = await openDialog();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "Retry" } });
    await submit();
    expect(within(dialog).getByText("-32602 invalid condition")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    });
    expect(within(dialog).getByRole("button", { name: "Creating…" })).toBeDisabled();
    expect(within(dialog).queryByText("-32602 invalid condition")).toBeNull();
    await act(async () => {
      finish({ id: "w-new" });
    });
    expect(screen.queryByRole("dialog", { name: "Create watcher" })).toBeNull();
  });

  it("closes the dialog and refetches after a successful create", async () => {
    watcherCreateMock.mockResolvedValue({ id: "w-new" });
    await openDialog();
    const before = listCalls();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "Ok" } });
    await submit();
    expect(screen.queryByRole("dialog", { name: "Create watcher" })).toBeNull();
    await waitFor(() => expect(listCalls()).toBe(before + 1));
  });

  it("keeps the dialog open with the error when create fails", async () => {
    watcherCreateMock.mockRejectedValueOnce(new Error("-32602 invalid condition"));
    const dialog = await openDialog();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "Bad" } });
    await submit();
    expect(within(dialog).getByText("-32602 invalid condition")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Create" })).not.toBeDisabled();
  });

  it("stringifies a non-Error create failure", async () => {
    watcherCreateMock.mockRejectedValueOnce("E_WATCHER");
    const dialog = await openDialog();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "Bad" } });
    await submit();
    expect(within(dialog).getByText("E_WATCHER")).toBeInTheDocument();
  });

  it("Cancel closes the dialog without creating", async () => {
    await openDialog();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "Draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: "Create watcher" })).toBeNull();
    expect(watcherCreateMock).not.toHaveBeenCalled();
  });

  it("re-enables Create once whitespace-only graph targets are filled in", async () => {
    await openDialog();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "G" } });
    enableGraph();
    fillTargets("   ", "u-1");
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    fillTargets("person", "u-1");
    expect(screen.getByRole("button", { name: "Create" })).not.toBeDisabled();
  });
});

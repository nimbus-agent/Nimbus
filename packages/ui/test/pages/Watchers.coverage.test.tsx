import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/ipc/client");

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
import { Watchers } from "../../src/pages/Watchers";
import { useNimbusStore } from "../../src/store";
import { answerDialog } from "../helpers/confirm-dialog";
import {
  CANDIDATES,
  enableGraph,
  fillTargets,
  listCalls,
  openDialog,
  renderPage,
  submit,
} from "./Watchers.coverage.test-helpers";

const WATCHER = {
  id: "w1",
  name: "PR opened",
  enabled: 1,
  condition_type: "incident_opened",
  condition_json: "{}",
  action_type: "notify",
  action_json: "{}",
  created_at: 0,
  last_checked_at: null,
  last_fired_at: null,
  graph_predicate_json: null,
};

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

describe("Watchers — relation candidates", () => {
  it("falls back to the built-in relation when the gateway cannot list them", async () => {
    watcherListCandidateRelationsMock.mockRejectedValueOnce(new Error("graph offline"));
    await openDialog();
    enableGraph();
    const select = screen.getByLabelText("Graph relation");
    expect(Array.from(select.querySelectorAll("option")).map((o) => o.value)).toEqual(["owned_by"]);
    expect(
      screen.getByText("Assigned to the target, or authored, opened, or posted by them"),
    ).toBeInTheDocument();
  });

  it("defaults to the gateway's first relation when that is not owned_by", async () => {
    watcherListCandidateRelationsMock.mockResolvedValueOnce({ relations: CANDIDATES.slice(1) });
    watcherCreateMock.mockResolvedValue({ id: "w-new" });
    await openDialog();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "Up" } });
    enableGraph();
    expect(screen.getByLabelText("Graph relation")).toHaveValue("upstream_of");

    fillTargets("repo", "nimbus");
    await submit();
    const params = watcherCreateMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(JSON.parse(String(params["graphPredicateJson"]))).toMatchObject({
      relation: "upstream_of",
    });
  });

  it("shows the chosen relation's description and sends that relation", async () => {
    watcherCreateMock.mockResolvedValue({ id: "w-new" });
    await openDialog();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "Upstream" } });
    enableGraph();
    expect(screen.getByText("Owned by the target")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Graph relation"), {
      target: { value: "upstream_of" },
    });
    expect(screen.getByText("Feeds into the target")).toBeInTheDocument();
    expect(screen.queryByText("Owned by the target")).toBeNull();

    fillTargets("repo", "nimbus");
    await submit();
    expect(watcherCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        graphPredicateJson: JSON.stringify({
          relation: "upstream_of",
          target: { type: "repo", externalId: "nimbus" },
        }),
      }),
    );
  });

  it("keeps owned_by when the gateway lists no relations at all", async () => {
    watcherListCandidateRelationsMock.mockResolvedValueOnce({ relations: [] });
    watcherCreateMock.mockResolvedValue({ id: "w-new" });
    await openDialog();
    fireEvent.change(screen.getByLabelText("Watcher name"), { target: { value: "Bare" } });
    enableGraph();
    expect(screen.getByLabelText("Graph relation").querySelectorAll("option")).toHaveLength(0);
    expect(screen.queryByText("Owned by the target")).toBeNull();

    fillTargets("person", "u-1");
    await submit();
    const params = watcherCreateMock.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(JSON.parse(String(params["graphPredicateJson"]))).toMatchObject({
      relation: "owned_by",
    });
  });
});

describe("Watchers — live predicate validation", () => {
  it("debounces edits so only the final predicate is validated", async () => {
    vi.useFakeTimers();
    watcherValidateConditionMock.mockResolvedValue({ matchCount: 2 });
    await openDialog();
    enableGraph();
    fillTargets("person", "u-1");
    act(() => {
      vi.advanceTimersByTime(300);
    });
    fireEvent.change(screen.getByLabelText("Target entity ID"), { target: { value: "u-2" } });
    act(() => {
      vi.advanceTimersByTime(499);
    });
    expect(watcherValidateConditionMock).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(watcherValidateConditionMock).toHaveBeenCalledTimes(1);
    expect(watcherValidateConditionMock).toHaveBeenCalledWith({
      graphPredicateJson: JSON.stringify({
        relation: "owned_by",
        target: { type: "person", externalId: "u-2" },
      }),
      conditionType: "incident_opened",
      sinceMs: Date.now() - 30 * 24 * 60 * 60 * 1000,
    });
    const result = screen.getByTestId("validation-result");
    expect(result).toHaveTextContent("2 matching item(s) in the last 30 days");
    expect(result.className).toContain("text-[var(--color-ok)]");
  });

  it("counts again for another condition", async () => {
    vi.useFakeTimers();
    watcherValidateConditionMock.mockResolvedValue({ matchCount: 2 });
    await openDialog();
    enableGraph();
    fillTargets("person", "u-1");
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    watcherValidateConditionMock.mockResolvedValue({ matchCount: 0 });
    fireEvent.change(screen.getByLabelText("Condition type"), { target: { value: "alert_fired" } });
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(watcherValidateConditionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ conditionType: "alert_fired" }),
    );
    expect(screen.getByTestId("validation-result")).toHaveTextContent("0 matching item(s)");
  });

  it("clears the result when a target becomes whitespace-only, without re-validating", async () => {
    vi.useFakeTimers();
    watcherValidateConditionMock.mockResolvedValue({ matchCount: 5 });
    await openDialog();
    enableGraph();
    fillTargets("person", "u-1");
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(screen.getByTestId("validation-result")).toHaveTextContent("5 matching");

    fireEvent.change(screen.getByLabelText("Target entity ID"), { target: { value: "   " } });
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByTestId("validation-result")).toBeNull();
    expect(watcherValidateConditionMock).toHaveBeenCalledTimes(1);
  });

  it("does not validate while the target type is whitespace-only", async () => {
    vi.useFakeTimers();
    watcherValidateConditionMock.mockResolvedValue({ matchCount: 1 });
    await openDialog();
    enableGraph();
    fillTargets("   ", "u-1");
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(watcherValidateConditionMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("validation-result")).toBeNull();
  });

  it("drops a pending validation when the graph predicate is switched off", async () => {
    vi.useFakeTimers();
    watcherValidateConditionMock.mockResolvedValue({ matchCount: 1 });
    await openDialog();
    enableGraph();
    fillTargets("person", "u-1");
    act(() => {
      vi.advanceTimersByTime(300);
    });
    // Unchecking unmounts the builder while its 500 ms debounce is still pending.
    enableGraph();
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(watcherValidateConditionMock).not.toHaveBeenCalled();
  });

  it("shows a non-Error validation failure as text in red", async () => {
    vi.useFakeTimers();
    watcherValidateConditionMock.mockRejectedValue("E_PREDICATE");
    await openDialog();
    enableGraph();
    fillTargets("repo", "r-1");
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    const result = screen.getByTestId("validation-result");
    expect(result).toHaveTextContent("E_PREDICATE");
    expect(result.className).toContain("text-[var(--color-danger-text)]");
  });
});

describe("Watchers — list and row actions in flight", () => {
  it("shows Loading… until the watcher list arrives, with no dialog open", async () => {
    let resolveList: (v: unknown) => void = () => {};
    callMock.mockImplementation((method: string) =>
      method === "watcher.list"
        ? new Promise((r) => {
            resolveList = r;
          })
        : Promise.reject(new Error(`unexpected method: ${method}`)),
    );
    render(
      <MemoryRouter>
        <Watchers />
      </MemoryRouter>,
    );
    expect(await screen.findByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Create watcher" })).toBeNull();

    await act(async () => {
      resolveList({ watchers: [WATCHER] });
    });
    expect(screen.queryByText("Loading…")).toBeNull();
    expect(screen.getByLabelText("PR opened enabled")).toBeInTheDocument();
  });

  it("disables the row controls while a pause is in flight, then refetches", async () => {
    let finish: (v: unknown) => void = () => {};
    watcherPauseMock.mockReturnValueOnce(
      new Promise((r) => {
        finish = r;
      }),
    );
    await renderPage([WATCHER, { ...WATCHER, id: "w2", name: "Deploy failed" }]);
    const before = listCalls();
    fireEvent.click(screen.getByLabelText("PR opened enabled"));
    expect(watcherPauseMock).toHaveBeenCalledWith("w1");
    expect(screen.getByLabelText("Deploy failed enabled")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete watcher Deploy failed" })).toBeDisabled();

    await act(async () => {
      finish({ ok: true });
    });
    await waitFor(() => expect(listCalls()).toBe(before + 1));
    expect(screen.getByLabelText("Deploy failed enabled")).not.toBeDisabled();
  });

  it("disables the row controls while a delete is in flight, then refetches", async () => {
    let finish: (v: unknown) => void = () => {};
    watcherDeleteMock.mockReturnValueOnce(
      new Promise((r) => {
        finish = r;
      }),
    );
    await renderPage([WATCHER]);
    const before = listCalls();
    fireEvent.click(screen.getByRole("button", { name: "Delete watcher PR opened" }));
    await answerDialog('Delete watcher "PR opened"?', "Delete");
    expect(watcherDeleteMock).toHaveBeenCalledWith("w1");
    expect(screen.getByLabelText("PR opened enabled")).toBeDisabled();

    await act(async () => {
      finish({ ok: true });
    });
    await waitFor(() => expect(listCalls()).toBe(before + 1));
    expect(screen.getByLabelText("PR opened enabled")).not.toBeDisabled();
  });

  it("disables the row controls while offline", async () => {
    await renderPage([WATCHER]);
    act(() => {
      useNimbusStore.setState({ connectionState: "disconnected" });
    });
    expect(screen.getByLabelText("PR opened enabled")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete watcher PR opened" })).toBeDisabled();
  });
});

describe("Watchers — row actions", () => {
  it("leaves the watcher alone when the delete confirmation is declined", async () => {
    await renderPage([WATCHER]);
    fireEvent.click(screen.getByRole("button", { name: "Delete watcher PR opened" }));
    await answerDialog('Delete watcher "PR opened"?', "Cancel");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(watcherDeleteMock).not.toHaveBeenCalled();
    expect(screen.getByLabelText("PR opened enabled")).not.toBeDisabled();
  });

  it.each([
    ["Pause", { ...WATCHER, enabled: 1 }, watcherPauseMock],
    ["Resume", { ...WATCHER, enabled: 0 }, watcherResumeMock],
  ])("says why a %s failed, until the next action", async (action, row, mock) => {
    mock.mockRejectedValueOnce(new Error("database is locked"));
    mock.mockResolvedValue({ ok: true });
    await renderPage([row]);
    fireEvent.click(screen.getByLabelText("PR opened enabled"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      `${action} of PR opened failed: database is locked`,
    );
    expect(screen.getByLabelText("PR opened enabled")).not.toBeDisabled();
    await act(async () => {
      fireEvent.click(screen.getByLabelText("PR opened enabled"));
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says why a delete failed", async () => {
    watcherDeleteMock.mockRejectedValue("no such watcher");
    await renderPage([WATCHER]);
    fireEvent.click(screen.getByRole("button", { name: "Delete watcher PR opened" }));
    await answerDialog('Delete watcher "PR opened"?', "Delete");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Delete of PR opened failed: no such watcher",
    );
    expect(screen.getByLabelText("PR opened enabled")).not.toBeDisabled();
  });

  it("collapses the history drawer from its own Close button", async () => {
    watcherListHistoryMock.mockResolvedValue({ events: [] });
    await renderPage([WATCHER]);
    fireEvent.click(screen.getByRole("button", { name: "History for PR opened" }));
    expect(await screen.findByText("No fires yet.")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "History for PR opened" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText("No fires yet.")).toBeNull();
    expect(screen.queryByRole("region", { name: "History for PR opened" })).toBeNull();
  });
});

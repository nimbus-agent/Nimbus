import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../../src/ipc/client");

import { DeleteServiceDialog } from "../../../../src/components/settings/data/DeleteServiceDialog";
import { dataDeleteMock, dataGetDeletePreflightMock } from "../../../../src/ipc/__mocks__/client";
import { useNimbusStore } from "../../../../src/store";

function row(service: string) {
  return {
    service,
    intervalMs: 60000,
    depth: "summary",
    enabled: true,
    health: "healthy",
  } as const;
}

function preflightFor(service: string) {
  return { service, itemCount: 12, embeddingCount: 3, vaultKeyCount: 1 };
}

function deleteResult(deleted: boolean, itemsToDelete = 12) {
  return {
    deleted,
    preflight: {
      service: "github",
      itemsToDelete,
      vecRowsToDelete: 0,
      syncTokensToDelete: 0,
      vaultEntriesToDelete: 1,
      vaultKeys: [],
      peopleToDelete: 0,
    },
  };
}

async function toPreview(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
  });
}

async function toConfirmAndDelete(service = "github"): Promise<void> {
  await toPreview();
  fireEvent.click(screen.getByRole("button", { name: "Proceed" }));
  fireEvent.change(screen.getByPlaceholderText(service), { target: { value: service } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  });
}

beforeEach(() => {
  dataGetDeletePreflightMock.mockReset();
  dataDeleteMock.mockReset();
  useNimbusStore.setState({
    deleteFlow: { status: "idle", service: null, errorKind: null, errorMessage: null },
    connectorsList: [row("github"), row("filesystem")],
  });
});

afterEach(() => {
  cleanup();
});

describe("DeleteServiceDialog — picking", () => {
  it("says no services are configured and keeps Next disabled", () => {
    useNimbusStore.setState({ connectorsList: [] });
    render(<DeleteServiceDialog onClose={() => {}} />);
    const select = screen.getByRole("combobox", { name: "Service" });
    expect(select).toBeDisabled();
    expect(screen.getByRole("option", { name: "No services configured" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  });

  it("preselects the first service once a connector list that arrived late is in", () => {
    useNimbusStore.setState({ connectorsList: [] });
    render(<DeleteServiceDialog onClose={() => {}} />);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();

    act(() => {
      useNimbusStore.setState({ connectorsList: [row("jira"), row("github")] });
    });
    expect(screen.getByRole("combobox", { name: "Service" })).toHaveValue("jira");
    expect(screen.getByRole("button", { name: "Next" })).not.toBeDisabled();
  });

  // 2026-12-12 Windows smoke pass: the list held all ~120 known connectors.
  it("lists only the services that are set up, never a not_configured one", () => {
    useNimbusStore.setState({
      connectorsList: [
        { ...row("airflow"), health: "not_configured" },
        row("github"),
        { ...row("gmail"), health: "unauthenticated" },
      ],
    });
    render(<DeleteServiceDialog onClose={() => {}} />);
    const names = screen.getAllByRole("option").map((o) => o.textContent);
    expect(names).toEqual(["github", "gmail"]);
    expect(screen.getByRole("combobox", { name: "Service" })).toHaveValue("github");
  });

  it("previews whichever service was picked", async () => {
    dataGetDeletePreflightMock.mockResolvedValue(preflightFor("filesystem"));
    render(<DeleteServiceDialog onClose={() => {}} />);
    expect(screen.getByRole("combobox", { name: "Service" })).toHaveValue("github");
    expect(screen.getByRole("combobox", { name: "Service" })).not.toBeDisabled();
    expect(screen.queryByTestId("preflight-loading")).toBeNull();
    expect(screen.queryByRole("option", { name: "No services configured" })).toBeNull();

    fireEvent.change(screen.getByRole("combobox", { name: "Service" }), {
      target: { value: "filesystem" },
    });
    await toPreview();
    expect(dataGetDeletePreflightMock).toHaveBeenCalledWith({ service: "filesystem" });
    expect(
      screen.getByRole("heading", { name: "Confirm deletion of filesystem" }),
    ).toBeInTheDocument();
    // The picker belongs to the first step only.
    expect(screen.queryByRole("heading", { name: "Delete service data" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Service" })).toBeNull();
  });

  // 12.7.3 Windows smoke pass: `blame` said "Deletes 0 items" and "Deleted 0 items" while 73,277
  // blame lines went.
  it("names the blame lines in the preview and the result, and hides the line when there are none", async () => {
    dataGetDeletePreflightMock.mockResolvedValue({ ...preflightFor("github"), blameLineCount: 5 });
    const done = deleteResult(true, 0);
    dataDeleteMock.mockResolvedValue({
      ...done,
      preflight: { ...done.preflight, blameLinesToDelete: 5 },
    });
    render(<DeleteServiceDialog onClose={() => {}} />);
    await toPreview();
    expect(screen.getByTestId("preflight-blame-lines")).toHaveTextContent("Deletes 5 blame lines");
    fireEvent.click(screen.getByRole("button", { name: "Proceed" }));
    fireEvent.change(screen.getByPlaceholderText("github"), { target: { value: "github" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    });
    expect(screen.getByText(/Deleted 0 items and 5 blame lines from/)).toBeInTheDocument();
  });

  it("shows no blame line and no people for a service without any", async () => {
    dataGetDeletePreflightMock.mockResolvedValue({
      ...preflightFor("github"),
      blameLineCount: 0,
      peopleCount: 0,
    });
    render(<DeleteServiceDialog onClose={() => {}} />);
    await toPreview();
    expect(screen.queryByTestId("preflight-blame-lines")).toBeNull();
    expect(screen.queryByTestId("preflight-people")).toBeNull();
  });

  it("names the people that go with the service in the preview", async () => {
    dataGetDeletePreflightMock.mockResolvedValue({ ...preflightFor("github"), peopleCount: 4 });
    render(<DeleteServiceDialog onClose={() => {}} />);
    await toPreview();
    expect(screen.getByTestId("preflight-people")).toHaveTextContent(
      "Deletes 4 records of people known only through this service",
    );
  });

  it("shows a calculating hint while the preflight is loading", async () => {
    let finish: (v: unknown) => void = () => {};
    dataGetDeletePreflightMock.mockReturnValueOnce(
      new Promise((r) => {
        finish = r;
      }),
    );
    render(<DeleteServiceDialog onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByTestId("preflight-loading")).toHaveTextContent("Calculating…");

    await act(async () => {
      finish(preflightFor("github"));
    });
    expect(screen.queryByTestId("preflight-loading")).toBeNull();
    expect(screen.getByRole("heading", { name: "Confirm deletion of github" })).toBeInTheDocument();
  });

  it("closes from the picker's Cancel", () => {
    const onClose = vi.fn();
    render(<DeleteServiceDialog onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("DeleteServiceDialog — navigation", () => {
  it("walks back from the confirmation to the preview and from the preview to the picker", async () => {
    dataGetDeletePreflightMock.mockResolvedValue(preflightFor("github"));
    render(<DeleteServiceDialog onClose={() => {}} />);
    await toPreview();
    fireEvent.click(screen.getByRole("button", { name: "Proceed" }));
    fireEvent.change(screen.getByPlaceholderText("github"), { target: { value: "git" } });

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("heading", { name: "Confirm deletion of github" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Proceed" }));
    expect(screen.getByPlaceholderText("github")).toHaveValue("git");

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("heading", { name: "Delete service data" })).toBeInTheDocument();
    // The earlier preflight finished: back on the picker there is nothing left "calculating".
    expect(screen.queryByTestId("preflight-loading")).toBeNull();
    expect(dataDeleteMock).not.toHaveBeenCalled();
  });
});

describe("DeleteServiceDialog — failures", () => {
  it("shows the preflight error and closes from the error step", async () => {
    dataGetDeletePreflightMock.mockRejectedValue(new Error("index busy"));
    const onClose = vi.fn();
    render(<DeleteServiceDialog onClose={onClose} />);
    await toPreview();
    expect(screen.getByRole("heading", { name: "Delete failed" })).toBeInTheDocument();
    expect(screen.getByText("index busy")).toBeInTheDocument();
    expect(screen.queryByTestId("preflight-loading")).toBeNull();
    // A preflight failure happens before anything was attempted: the flow state is untouched.
    expect(useNimbusStore.getState().deleteFlow.status).toBe("idle");

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("records a delete failure against the service", async () => {
    dataGetDeletePreflightMock.mockResolvedValue(preflightFor("github"));
    dataDeleteMock.mockRejectedValue(new Error("vault locked"));
    render(<DeleteServiceDialog onClose={() => {}} />);
    await toConfirmAndDelete();

    expect(screen.getByRole("heading", { name: "Delete failed" })).toBeInTheDocument();
    expect(screen.getByText("vault locked")).toBeInTheDocument();
    expect(useNimbusStore.getState().deleteFlow).toEqual({
      status: "error",
      errorKind: "rpc_failed",
      errorMessage: "vault locked",
      service: "github",
    });
  });

  it("falls back to a generic message when the failure carries no message", async () => {
    dataGetDeletePreflightMock.mockResolvedValue(preflightFor("github"));
    dataDeleteMock.mockRejectedValue("E_PLAIN");
    render(<DeleteServiceDialog onClose={() => {}} />);
    await toConfirmAndDelete();
    expect(screen.getByText("Delete failed — data unchanged.")).toBeInTheDocument();
    expect(screen.queryByText("E_PLAIN")).toBeNull();
  });
});

describe("DeleteServiceDialog — rehydrated store", () => {
  const STORE_KEY = "nimbus-ui-store";

  afterEach(() => {
    localStorage.removeItem(STORE_KEY);
  });

  // `connectorsList` is persisted, and zustand's default merge is a shallow spread, so a stored
  // `null` (an old or hand-edited entry) replaces the slice's `[]` default on rehydration.
  it("treats a rehydrated null connector list as no configured services", async () => {
    localStorage.setItem(
      STORE_KEY,
      JSON.stringify({ state: { connectorsList: null }, version: 1 }),
    );
    await act(async () => {
      await useNimbusStore.persist.rehydrate();
    });
    // Premise: rehydration really delivered the null, so the dialog's fallback is what is tested.
    expect(useNimbusStore.getState().connectorsList).toBeNull();

    render(<DeleteServiceDialog onClose={() => {}} />);
    expect(screen.getByRole("combobox", { name: "Service" })).toBeDisabled();
    expect(screen.getByRole("option", { name: "No services configured" })).toBeInTheDocument();
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Next" })).toBeDisabled();
  });
});

describe("DeleteServiceDialog — deleting", () => {
  it("shows progress and records the running flow until the delete settles", async () => {
    let finish: (v: unknown) => void = () => {};
    dataGetDeletePreflightMock.mockResolvedValue(preflightFor("github"));
    dataDeleteMock.mockReturnValueOnce(
      new Promise((r) => {
        finish = r;
      }),
    );
    render(<DeleteServiceDialog onClose={() => {}} />);
    await toConfirmAndDelete();

    expect(screen.getByRole("heading", { name: "Deleting…" })).toBeInTheDocument();
    expect(screen.getByText("Removing data for github.")).toBeInTheDocument();
    expect(useNimbusStore.getState().deleteFlow).toMatchObject({
      status: "running",
      service: "github",
    });

    await act(async () => {
      finish(deleteResult(true, 7));
    });
    expect(screen.getByText(/Deleted 7 items from/)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Deleting…" })).toBeNull();
    expect(useNimbusStore.getState().deleteFlow.status).toBe("idle");
  });

  it("says nothing was deleted when the gateway reports deleted: false", async () => {
    dataGetDeletePreflightMock.mockResolvedValue(preflightFor("github"));
    dataDeleteMock.mockResolvedValue(deleteResult(false));
    const onClose = vi.fn();
    render(<DeleteServiceDialog onClose={onClose} />);
    await toConfirmAndDelete();
    expect(
      screen.getByText("Nothing was deleted (server returned `deleted: false`)."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Deleted \d+ items/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

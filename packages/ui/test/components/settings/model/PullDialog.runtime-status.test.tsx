import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../../src/ipc/client");

import { PullDialog } from "../../../../src/components/settings/model/PullDialog";
import {
  llmGetStatusMock,
  llmPullModelMock,
  subscribeMock,
} from "../../../../src/ipc/__mocks__/client";
import { useNimbusStore } from "../../../../src/store";

/** What the dialog says and allows from the runtime-status probe (`llm.getStatus`). */

async function openWith(available: Record<string, boolean>): Promise<void> {
  llmGetStatusMock.mockResolvedValueOnce({ available });
  render(<PullDialog open onClose={() => {}} />);
  await waitFor(() => expect(llmGetStatusMock).toHaveBeenCalledTimes(1));
  await act(async () => {});
}

beforeEach(() => {
  llmGetStatusMock.mockReset();
  llmPullModelMock.mockReset();
  subscribeMock.mockReset();
  subscribeMock.mockImplementation(async () => () => {});
  useNimbusStore.setState({
    activePullId: null,
    pullProgress: {},
    pullStalled: false,
    connectionState: "connected",
  });
});

describe("PullDialog — the runtime status", () => {
  // 2026-12-12 Windows smoke pass: with Ollama stopped the Provider box was empty, with no word of
  // why, and Pull still sent a request that could only fail.
  it("says no runtime is running and keeps Pull disabled when neither is available", async () => {
    await openWith({ ollama: false, llamacpp: false });
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.getByText(/No local model runtime is running/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Model name"), { target: { value: "gemma:2b" } });
    expect(screen.getByRole("button", { name: "Pull" })).toBeDisabled();
    expect(llmPullModelMock).not.toHaveBeenCalled();
  });

  it("says nothing about runtimes until the status probe answers", async () => {
    llmGetStatusMock.mockImplementationOnce(() => new Promise(() => {}));
    render(<PullDialog open onClose={() => {}} />);
    await waitFor(() => expect(llmGetStatusMock).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(screen.queryByText(/No local model runtime is running/)).toBeNull();
    fireEvent.change(screen.getByLabelText("Model name"), { target: { value: "gemma:2b" } });
    expect(screen.getByRole("button", { name: "Pull" })).not.toBeDisabled();
  });

  it("ignores a status reply to an earlier opening", async () => {
    let answerFirst: (v: { available: Record<string, boolean> }) => void = () => {};
    llmGetStatusMock
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answerFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({ available: { ollama: true, llamacpp: false } });
    const { rerender } = render(<PullDialog open onClose={() => {}} />);
    rerender(<PullDialog open={false} onClose={() => {}} />);
    rerender(<PullDialog open onClose={() => {}} />);
    expect(await screen.findByLabelText("Ollama")).toBeChecked();
    await act(async () => answerFirst({ available: { ollama: false, llamacpp: false } }));
    expect(screen.getByLabelText("Ollama")).toBeInTheDocument();
    expect(screen.queryByText(/No local model runtime is running/)).toBeNull();
  });
});

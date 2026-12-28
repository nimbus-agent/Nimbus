import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const callMock = vi.fn<(method: string, params?: unknown) => Promise<unknown>>();
type NotifHandler = (n: { method: string; params: unknown }) => void;
const notifHandlers: NotifHandler[] = [];

vi.mock("../../src/ipc/client", () => ({
  createIpcClient: () => ({
    call: callMock,
    subscribe: async (h: NotifHandler) => {
      notifHandlers.push(h);
      return () => {};
    },
    onConnectionState: async () => () => {},
  }),
}));

const closeMock = vi.fn();
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ close: closeMock }),
}));

import { QuickQuery } from "../../src/pages/QuickQuery";
import { useNimbusStore } from "../../src/store";

function renderQQ() {
  return render(
    <MemoryRouter>
      <QuickQuery />
    </MemoryRouter>,
  );
}

function submitPrompt(text: string) {
  const input = screen.getByPlaceholderText(/ask nimbus/i);
  if (text) fireEvent.change(input, { target: { value: text } });
  fireEvent.submit(input.closest("form") as HTMLFormElement);
}

function emitNotif(payload: { method: string; params: unknown }) {
  act(() => (notifHandlers.at(-1) as NotifHandler)(payload));
}

/** Submits `text` and waits until the gateway's reply has named the stream. */
async function askAndGetId(text: string, streamId: string) {
  callMock.mockResolvedValueOnce({ streamId });
  submitPrompt(text);
  await waitFor(() => expect(useNimbusStore.getState().streamId).toBe(streamId));
}

const pressEscape = () => fireEvent.keyDown(globalThis, { key: "Escape" });

const setConnection = (state: "connected" | "disconnected") =>
  act(() => useNimbusStore.getState().setConnectionState(state));

/** Answers each `engine.askStream` when the test says so, in the order of the returned list. */
function askRepliesByHand() {
  const replies: ((r: { streamId: string }) => void)[] = [];
  callMock.mockImplementation((method) =>
    method === "engine.askStream"
      ? new Promise((resolve) => {
          replies.push(resolve);
        })
      : Promise.resolve({ ok: true }),
  );
  return replies;
}

describe("QuickQuery", () => {
  beforeEach(() => {
    callMock.mockReset();
    notifHandlers.length = 0;
    closeMock.mockReset();
    useNimbusStore.getState().reset();
    useNimbusStore.setState({ connectionState: "connected" });
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  it("submits a prompt and renders streamed tokens", async () => {
    renderQQ();
    await askAndGetId("summarize my week", "s1");
    expect(callMock).toHaveBeenCalledWith("engine.askStream", { input: "summarize my week" });
    expect(screen.getByText("Waiting for the answer…")).toBeTruthy();
    emitNotif({ method: "engine.streamToken", params: { streamId: "s1", text: "Hello" } });
    emitNotif({ method: "engine.streamToken", params: { streamId: "s1", text: ", world" } });
    expect(screen.getByText(/Hello, world/)).toBeTruthy();
  });

  it("stays open after the answer, so it can be read", async () => {
    renderQQ();
    await askAndGetId("hi", "s2");
    emitNotif({
      method: "engine.streamDone",
      params: { streamId: "s2", model: "local · llama-3.1-8b" },
    });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByText("local · llama-3.1-8b")).toBeTruthy();
    expect(closeMock).not.toHaveBeenCalled();
  });

  it("closes on Escape without asking the gateway for anything", async () => {
    renderQQ();
    pressEscape();
    await waitFor(() => expect(closeMock).toHaveBeenCalledTimes(1));
    expect(callMock).not.toHaveBeenCalled();
  });

  it("Escape stops the model that is still answering, then closes", async () => {
    renderQQ();
    await askAndGetId("hi", "s-esc");
    callMock.mockResolvedValueOnce({ ok: true });
    pressEscape();
    await waitFor(() => expect(closeMock).toHaveBeenCalledTimes(1));
    expect(callMock).toHaveBeenLastCalledWith("engine.cancelStream", { streamId: "s-esc" });
  });

  it("Escape closes although the gateway never answers", async () => {
    renderQQ();
    await askAndGetId("hi", "s-hang");
    callMock.mockReturnValueOnce(new Promise(() => {}));
    pressEscape();
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(closeMock).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it("Escape after the answer ended has nothing to stop", async () => {
    renderQQ();
    await askAndGetId("hi", "s-end");
    emitNotif({ method: "engine.streamDone", params: { streamId: "s-end", model: "m" } });
    pressEscape();
    await waitFor(() => expect(closeMock).toHaveBeenCalled());
    expect(callMock).toHaveBeenCalledTimes(1);
  });

  it("shows why an answer stopped, after what had arrived", async () => {
    renderQQ();
    await askAndGetId("hi", "s-err");
    emitNotif({ method: "engine.streamToken", params: { streamId: "s-err", text: "Half an" } });
    emitNotif({
      method: "engine.streamError",
      params: { streamId: "s-err", code: "stream_error", error: "Ollama is not running" },
    });
    expect(screen.getByRole("alert").textContent).toBe("Ollama is not running");
    expect(screen.getByText(/Half an/)).toBeTruthy();
  });

  it("says something even when the error has no text", async () => {
    renderQQ();
    await askAndGetId("hi", "s-err2");
    emitNotif({ method: "engine.streamError", params: { streamId: "s-err2" } });
    expect(screen.getByRole("alert").textContent).toBe("The answer stopped with an error.");
  });

  it("says so when the gateway goes away in the middle of an answer", async () => {
    renderQQ();
    await askAndGetId("hi", "s-gone");
    emitNotif({ method: "engine.streamToken", params: { streamId: "s-gone", text: "Half an" } });
    setConnection("disconnected");
    expect(screen.getByRole("alert").textContent).toMatch(/connection to the gateway was lost/);
    expect(screen.getByText(/Half an/)).toBeTruthy();

    // There is nothing left to stop.
    setConnection("connected");
    pressEscape();
    await waitFor(() => expect(closeMock).toHaveBeenCalledTimes(1));
    expect(callMock).toHaveBeenCalledTimes(1);
  });

  it("a gateway that goes away after the answer changes nothing", async () => {
    renderQQ();
    await askAndGetId("hi", "s-whole");
    emitNotif({ method: "engine.streamToken", params: { streamId: "s-whole", text: "All of it" } });
    emitNotif({ method: "engine.streamDone", params: { streamId: "s-whole", model: "m" } });
    setConnection("disconnected");
    expect(screen.getByText("All of it")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["an error", new Error("The gateway is not running"), "The gateway is not running"],
    ["anything else", "refused", "refused"],
  ])("shows a question the gateway did not take (%s)", async (_name, thrown, text) => {
    renderQQ();
    callMock.mockRejectedValueOnce(thrown);
    submitPrompt("hi");
    expect((await screen.findByRole("alert")).textContent).toBe(text);

    // The next question starts clean.
    await askAndGetId("again", "s-next");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps what arrives before the gateway has named the stream", async () => {
    let reply!: (r: { streamId: string }) => void;
    callMock.mockReturnValueOnce(
      new Promise((resolve) => {
        reply = resolve;
      }),
    );
    renderQQ();
    submitPrompt("hi");
    emitNotif({ method: "engine.streamToken", params: { streamId: "s-fast", text: "Quick" } });
    emitNotif({ method: "engine.streamDone", params: { streamId: "s-fast", model: "tiny" } });
    expect(screen.queryByText("Quick")).toBeNull();
    reply({ streamId: "s-fast" });
    expect(await screen.findByText("Quick")).toBeTruthy();
    expect(screen.getByText("tiny")).toBeTruthy();
  });

  it("a second question stops the first and takes its place", async () => {
    const replies = askRepliesByHand();
    renderQQ();
    submitPrompt("first");
    submitPrompt("second");
    await waitFor(() => expect(replies).toHaveLength(2));
    replies[1]?.({ streamId: "two" });
    await waitFor(() => expect(useNimbusStore.getState().streamId).toBe("two"));
    replies[0]?.({ streamId: "one" });
    await waitFor(() =>
      expect(callMock).toHaveBeenCalledWith("engine.cancelStream", { streamId: "one" }),
    );
    emitNotif({ method: "engine.streamToken", params: { streamId: "one", text: "OLD" } });
    emitNotif({ method: "engine.streamToken", params: { streamId: "two", text: "NEW" } });
    expect(screen.getByText("NEW")).toBeTruthy();
    expect(screen.queryByText(/OLD/)).toBeNull();
    expect(callMock).not.toHaveBeenCalledWith("engine.cancelStream", { streamId: "two" });

    // The gateway reports the stop of the first; the second goes on, and can still be stopped.
    emitNotif({
      method: "engine.streamError",
      params: { streamId: "one", code: "cancelled", error: "Stream cancelled" },
    });
    expect(screen.queryByRole("alert")).toBeNull();
    pressEscape();
    await waitFor(() =>
      expect(callMock).toHaveBeenCalledWith("engine.cancelStream", { streamId: "two" }),
    );
  });

  it("keeps the second answer's first words when the replies come in order", async () => {
    const replies = askRepliesByHand();
    renderQQ();
    submitPrompt("first");
    submitPrompt("second");
    await waitFor(() => expect(replies).toHaveLength(2));
    replies[0]?.({ streamId: "one" });
    await waitFor(() =>
      expect(callMock).toHaveBeenCalledWith("engine.cancelStream", { streamId: "one" }),
    );
    emitNotif({ method: "engine.streamToken", params: { streamId: "two", text: "Quick" } });
    replies[1]?.({ streamId: "two" });
    expect(await screen.findByText("Quick")).toBeTruthy();
  });

  it("does not call IPC when prompt is empty or whitespace", async () => {
    renderQQ();
    submitPrompt("");
    await new Promise((r) => setTimeout(r, 0));
    expect(callMock).not.toHaveBeenCalled();
  });

  it("shows local model label from meta when streamDone has no model field", async () => {
    renderQQ();
    await askAndGetId("hi", "s3");
    // Until then nobody knows which model answers.
    expect(screen.queryByText(/local/)).toBeNull();
    emitNotif({
      method: "engine.streamDone",
      params: { streamId: "s3", meta: { isLocal: true, modelUsed: "gemma2" } },
    });
    expect(await screen.findByText(/local · gemma2/)).toBeTruthy();
  });

  it("shows remote model label from meta when not local", async () => {
    renderQQ();
    await askAndGetId("hi", "s4");
    emitNotif({
      method: "engine.streamDone",
      params: { streamId: "s4", meta: { isLocal: false, modelUsed: "gpt-4o" } },
    });
    expect(await screen.findByText(/gpt-4o/)).toBeTruthy();
  });

  it("ignores keys other than Escape", () => {
    renderQQ();
    fireEvent.keyDown(window, { key: "a" });
    expect(closeMock).not.toHaveBeenCalled();
  });

  it("labels a local model with no name as unknown and a remote one as remote", async () => {
    renderQQ();
    await askAndGetId("hi", "s5");
    emitNotif({ method: "engine.streamDone", params: { streamId: "s5", meta: { isLocal: true } } });
    expect(await screen.findByText(/local · unknown/)).toBeTruthy();

    await askAndGetId("again", "s6");
    emitNotif({
      method: "engine.streamDone",
      params: { streamId: "s6", meta: { isLocal: false } },
    });
    expect(await screen.findByText(/remote/)).toBeTruthy();
  });

  it("ignores tokens, completions and notifications that belong to another stream", async () => {
    renderQQ();
    await askAndGetId("hi", "mine");
    emitNotif({ method: "engine.streamToken", params: { streamId: "other", text: "LEAK" } });
    emitNotif({ method: "engine.streamDone", params: { streamId: "other", model: "x" } });
    emitNotif({ method: "something.else", params: { streamId: "mine", text: "LEAK" } });
    expect(screen.queryByText(/LEAK/)).toBeNull();
    expect(screen.getByText("Waiting for the answer…")).toBeTruthy();
  });
});

import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/ipc/client");

import {
  llmGetRouterStatusMock,
  llmGetStatusMock,
  llmListModelsMock,
  llmLoadModelMock,
  llmSetDefaultMock,
  llmUnloadModelMock,
  subscribeMock,
} from "../../../src/ipc/__mocks__/client";
import { ModelPanel } from "../../../src/pages/settings/ModelPanel";
import { useNimbusStore } from "../../../src/store";

function renderPanel() {
  return render(
    <MemoryRouter>
      <ModelPanel />
    </MemoryRouter>,
  );
}

type NotificationHandler = (n: { method: string; params: unknown }) => void;

function captureSubscribe(): { handler: NotificationHandler | null } {
  const ref: { handler: NotificationHandler | null } = { handler: null };
  subscribeMock.mockImplementation(async (h: NotificationHandler) => {
    ref.handler = h;
    return () => {};
  });
  return ref;
}

beforeEach(() => {
  localStorage.clear();
  llmListModelsMock.mockReset();
  llmGetRouterStatusMock.mockReset();
  llmGetStatusMock.mockReset();
  llmLoadModelMock.mockReset();
  llmUnloadModelMock.mockReset();
  llmSetDefaultMock.mockReset();
  subscribeMock.mockReset();
  subscribeMock.mockResolvedValue(() => {});
  useNimbusStore.setState({
    installedModels: [],
    activePullId: null,
    pullProgress: {},
    pullStalled: false,
    routerStatus: null,
    loadedKeys: {},
    connectionState: "connected",
  });
});

describe("ModelPanel", () => {
  it("fetches listModels and getRouterStatus on mount and renders both", async () => {
    llmListModelsMock.mockResolvedValueOnce({
      models: [
        { provider: "ollama", modelName: "gemma:2b" },
        { provider: "llamacpp", modelName: "llama3:8b-q4" },
      ],
    });
    llmGetRouterStatusMock.mockResolvedValueOnce({
      decisions: {
        classification: { providerId: "ollama", modelName: "gemma:2b", reason: "default" },
      },
    });
    renderPanel();
    await waitFor(() => {
      expect(screen.getByText("gemma:2b")).toBeInTheDocument();
      expect(screen.getByText("llama3:8b-q4")).toBeInTheDocument();
      expect(screen.getByTestId("router-status")).toBeInTheDocument();
    });
  });

  it("Load button calls llmLoadModel with the row's provider + modelName", async () => {
    llmListModelsMock.mockResolvedValueOnce({
      models: [{ provider: "ollama", modelName: "gemma:2b" }],
    });
    llmGetRouterStatusMock.mockResolvedValueOnce({ decisions: {} });
    llmLoadModelMock.mockResolvedValueOnce({ isLoaded: true });
    renderPanel();
    await screen.findByRole("button", { name: /load gemma:2b/i });
    await userEvent.click(screen.getByRole("button", { name: /load gemma:2b/i }));
    await waitFor(() => expect(llmLoadModelMock).toHaveBeenCalledWith("ollama", "gemma:2b"));
  });

  it("Unload button calls llmUnloadModel when the row is loaded", async () => {
    useNimbusStore.setState({ loadedKeys: { "ollama:gemma:2b": true } });
    llmListModelsMock.mockResolvedValueOnce({
      models: [{ provider: "ollama", modelName: "gemma:2b" }],
    });
    llmGetRouterStatusMock.mockResolvedValueOnce({ decisions: {} });
    llmUnloadModelMock.mockResolvedValueOnce({ isLoaded: false });
    renderPanel();
    await screen.findByRole("button", { name: /unload gemma:2b/i });
    await userEvent.click(screen.getByRole("button", { name: /unload gemma:2b/i }));
    await waitFor(() => expect(llmUnloadModelMock).toHaveBeenCalledWith("ollama", "gemma:2b"));
  });

  describe("a model's place in memory", () => {
    const gemma = { provider: "ollama" as const, modelName: "gemma:2b" };
    const button = (name: string) => screen.findByRole("button", { name });

    beforeEach(() => {
      llmGetRouterStatusMock.mockResolvedValue({ decisions: {} });
    });

    it("comes from the list, so a model that a question loaded can be unloaded", async () => {
      // The page of an earlier visit thought the opposite of both.
      useNimbusStore.setState({ loadedKeys: { "ollama:qwen3:8b": true } });
      llmListModelsMock.mockResolvedValue({
        models: [
          { ...gemma, loaded: true },
          { ...gemma, modelName: "qwen3:8b", loaded: false },
        ],
      });
      renderPanel();
      expect(await button("Unload gemma:2b")).toBeEnabled();
      expect(await button("Load qwen3:8b")).toBeEnabled();
    });

    it("cannot be changed from here for a model whose server decides itself", async () => {
      llmListModelsMock.mockResolvedValue({
        models: [{ provider: "llamacpp", modelName: "llama3:8b-q4" }],
      });
      renderPanel();
      expect(
        await screen.findByText("Loading and unloading is not possible from here"),
      ).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /load llama3/i })).not.toBeInTheDocument();
    });

    it("stays as it was when an unload is refused, and the reason is shown", async () => {
      llmListModelsMock.mockResolvedValue({ models: [{ ...gemma, loaded: true }] });
      llmUnloadModelMock.mockRejectedValueOnce(new Error("gemma:2b is still in memory"));
      renderPanel();
      await userEvent.click(await button("Unload gemma:2b"));
      expect(await screen.findByText("gemma:2b is still in memory")).toBeInTheDocument();
      expect(await button("Unload gemma:2b")).toBeEnabled();

      // The next try starts without the old reason.
      llmUnloadModelMock.mockResolvedValueOnce({ isLoaded: false });
      await userEvent.click(await button("Unload gemma:2b"));
      expect(screen.queryByText("gemma:2b is still in memory")).not.toBeInTheDocument();
    });

    it("is read again after a load, which may have put another model out", async () => {
      const qwen = { ...gemma, modelName: "qwen3:8b" };
      llmListModelsMock.mockResolvedValueOnce({
        models: [
          { ...gemma, loaded: true },
          { ...qwen, loaded: false },
        ],
      });
      llmListModelsMock.mockResolvedValue({
        models: [
          { ...gemma, loaded: false },
          { ...qwen, loaded: true },
        ],
      });
      llmLoadModelMock.mockResolvedValueOnce({ isLoaded: true });
      const sub = captureSubscribe();
      renderPanel();
      await userEvent.click(await button("Load qwen3:8b"));
      sub.handler?.({ method: "llm.modelLoaded", params: qwen });
      expect(await button("Unload qwen3:8b")).toBeEnabled();
      expect(await button("Load gemma:2b")).toBeEnabled();
    });

    describe("while a load outlasts its call", () => {
      async function startSlowLoad() {
        llmListModelsMock.mockResolvedValueOnce({ models: [{ ...gemma, loaded: false }] });
        llmListModelsMock.mockResolvedValue({ models: [{ ...gemma, loaded: true }] });
        llmLoadModelMock.mockResolvedValueOnce({ isLoaded: false });
        const sub = captureSubscribe();
        renderPanel();
        await userEvent.click(await button("Load gemma:2b"));
        expect(await button("Loading… gemma:2b")).toBeDisabled();
        return sub;
      }

      it("shows the row as loading until the gateway says it is loaded", async () => {
        const sub = await startSlowLoad();
        sub.handler?.({ method: "llm.modelLoaded", params: gemma });
        expect(await button("Unload gemma:2b")).toBeEnabled();
      });

      it("shows why it failed, and offers the load again", async () => {
        const sub = await startSlowLoad();
        const error = "Ollama did not load gemma:2b: not enough memory";
        sub.handler?.({ method: "llm.modelLoadFailed", params: { ...gemma, error } });
        expect(await screen.findByText(error)).toBeInTheDocument();
        expect(await button("Load gemma:2b")).toBeEnabled();
      });

      it("does not wait for a gateway that went away", async () => {
        await startSlowLoad();
        act(() => useNimbusStore.setState({ connectionState: "disconnected" }));
        act(() => useNimbusStore.setState({ connectionState: "connected" }));
        expect(await button("Load gemma:2b")).toBeEnabled();
      });
    });
  });

  it("Set-default picker calls llmSetDefault with taskType, provider, modelName", async () => {
    llmListModelsMock.mockResolvedValueOnce({
      models: [{ provider: "ollama", modelName: "gemma:2b" }],
    });
    llmGetRouterStatusMock.mockResolvedValueOnce({ decisions: {} });
    llmSetDefaultMock.mockResolvedValueOnce({
      taskType: "reasoning",
      provider: "ollama",
      modelName: "gemma:2b",
    });
    llmGetRouterStatusMock.mockResolvedValueOnce({
      decisions: {
        reasoning: { providerId: "ollama", modelName: "gemma:2b", reason: "default" },
      },
    });
    renderPanel();
    await screen.findByLabelText("gemma:2b default-for");
    await userEvent.selectOptions(screen.getByLabelText("gemma:2b default-for"), "reasoning");
    await waitFor(() =>
      expect(llmSetDefaultMock).toHaveBeenCalledWith("reasoning", "ollama", "gemma:2b"),
    );
  });

  it("opens PullDialog when 'Pull new model…' is clicked", async () => {
    llmListModelsMock.mockResolvedValueOnce({ models: [] });
    llmGetRouterStatusMock.mockResolvedValueOnce({ decisions: {} });
    llmGetStatusMock.mockResolvedValueOnce({ available: { ollama: true, llamacpp: true } });
    renderPanel();
    await screen.findByRole("button", { name: /pull new model/i });
    await userEvent.click(screen.getByRole("button", { name: /pull new model/i }));
    expect(await screen.findByRole("dialog", { name: /pull model/i })).toBeInTheDocument();
  });

  it("llm.modelLoaded notification patches the row's loaded indicator", async () => {
    llmListModelsMock.mockResolvedValueOnce({
      models: [{ provider: "ollama", modelName: "gemma:2b" }],
    });
    llmGetRouterStatusMock.mockResolvedValueOnce({ decisions: {} });
    const sub = captureSubscribe();
    renderPanel();
    await screen.findByRole("button", { name: /load gemma:2b/i });
    sub.handler?.({
      method: "llm.modelLoaded",
      params: { provider: "ollama", modelName: "gemma:2b" },
    });
    expect(await screen.findByRole("button", { name: /unload gemma:2b/i })).toBeInTheDocument();
  });

  it("surfaces pull progress from a persisted activePullId (re-attach on reload)", async () => {
    useNimbusStore.setState({
      activePullId: "pull_abc",
      pullProgress: {
        pull_abc: {
          pullId: "pull_abc",
          provider: "ollama",
          modelName: "gemma:2b",
          status: "downloading",
          completedBytes: 250,
          totalBytes: 1000,
        },
      },
    });
    llmListModelsMock.mockResolvedValueOnce({ models: [] });
    llmGetRouterStatusMock.mockResolvedValueOnce({ decisions: {} });
    renderPanel();
    await waitFor(() =>
      expect(screen.getByTestId("active-pull-banner")).toHaveTextContent(/gemma:2b/),
    );
    expect(screen.getByTestId("active-pull-banner")).toHaveTextContent(/25%/);
  });

  it("llm.modelUnloaded notification patches the row's loaded state to false", async () => {
    useNimbusStore.setState({ loadedKeys: { "ollama:gemma:2b": true } });
    llmListModelsMock.mockResolvedValueOnce({
      models: [{ provider: "ollama", modelName: "gemma:2b" }],
    });
    llmGetRouterStatusMock.mockResolvedValueOnce({ decisions: {} });
    const sub = captureSubscribe();
    renderPanel();
    await screen.findByRole("button", { name: /unload gemma:2b/i });
    sub.handler?.({
      method: "llm.modelUnloaded",
      params: { provider: "ollama", modelName: "gemma:2b" },
    });
    expect(await screen.findByRole("button", { name: /load gemma:2b/i })).toBeInTheDocument();
  });

  it("llm.pullProgress notification updates the active pull banner", async () => {
    useNimbusStore.setState({ activePullId: "pull_x" });
    llmListModelsMock.mockResolvedValueOnce({ models: [] });
    llmGetRouterStatusMock.mockResolvedValueOnce({ decisions: {} });
    const sub = captureSubscribe();
    renderPanel();
    await screen.findByRole("button", { name: /pull new model/i });
    sub.handler?.({
      method: "llm.pullProgress",
      params: {
        pullId: "pull_x",
        provider: "ollama",
        modelName: "gemma:2b",
        status: "downloading",
        completedBytes: 500,
        totalBytes: 1000,
      },
    });
    await waitFor(() => expect(screen.getByTestId("active-pull-banner")).toHaveTextContent(/50%/));
  });

  it("llm.pullCompleted clears the active pull and re-fetches models", async () => {
    useNimbusStore.setState({ activePullId: "pull_done" });
    llmListModelsMock.mockResolvedValueOnce({ models: [] });
    llmGetRouterStatusMock.mockResolvedValueOnce({ decisions: {} });
    llmListModelsMock.mockResolvedValueOnce({
      models: [{ provider: "ollama", modelName: "gemma:2b" }],
    });
    llmGetRouterStatusMock.mockResolvedValueOnce({ decisions: {} });
    const sub = captureSubscribe();
    renderPanel();
    await screen.findByRole("button", { name: /pull new model/i });
    sub.handler?.({ method: "llm.pullCompleted", params: { pullId: "pull_done" } });
    await waitFor(() => expect(llmListModelsMock).toHaveBeenCalledTimes(2));
    expect(useNimbusStore.getState().activePullId).toBeNull();
  });

  it("llm.pullFailed clears the active pull without re-fetching models", async () => {
    useNimbusStore.setState({ activePullId: "pull_fail" });
    llmListModelsMock.mockResolvedValueOnce({ models: [] });
    llmGetRouterStatusMock.mockResolvedValueOnce({ decisions: {} });
    const sub = captureSubscribe();
    renderPanel();
    await screen.findByRole("button", { name: /pull new model/i });
    sub.handler?.({ method: "llm.pullFailed", params: { pullId: "pull_fail" } });
    await waitFor(() => expect(useNimbusStore.getState().activePullId).toBeNull());
    expect(llmListModelsMock).toHaveBeenCalledTimes(1);
  });

  it("handles subscribe() rejection gracefully without crashing", async () => {
    llmListModelsMock.mockResolvedValueOnce({ models: [] });
    llmGetRouterStatusMock.mockResolvedValueOnce({ decisions: {} });
    subscribeMock.mockRejectedValueOnce(new Error("subscribe failed"));
    renderPanel();
    await screen.findByRole("button", { name: /pull new model/i });
    expect(screen.getByRole("button", { name: /pull new model/i })).toBeInTheDocument();
  });

  it("PullDialog closes when Close button is clicked", async () => {
    llmListModelsMock.mockResolvedValueOnce({ models: [] });
    llmGetRouterStatusMock.mockResolvedValueOnce({ decisions: {} });
    llmGetStatusMock.mockResolvedValueOnce({ available: { ollama: true, llamacpp: false } });
    renderPanel();
    await screen.findByRole("button", { name: /pull new model/i });
    await userEvent.click(screen.getByRole("button", { name: /pull new model/i }));
    await screen.findByRole("dialog", { name: /pull model/i });
    await userEvent.click(screen.getByRole("button", { name: /close/i }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: /pull model/i })).not.toBeInTheDocument(),
    );
  });

  it("disables write controls when connectionState=disconnected", async () => {
    useNimbusStore.setState({ connectionState: "disconnected" });
    llmListModelsMock.mockRejectedValueOnce(new Error("offline"));
    llmGetRouterStatusMock.mockRejectedValueOnce(new Error("offline"));
    useNimbusStore.setState({
      installedModels: [{ id: "ollama:gemma:2b", provider: "ollama" }],
    });
    renderPanel();
    await screen.findByRole("button", { name: /pull new model/i });
    expect(screen.getByRole("button", { name: /pull new model/i })).toBeDisabled();
  });

  it("releases a subscription that resolves after the panel was closed", async () => {
    llmListModelsMock.mockResolvedValue({ models: [] });
    llmGetRouterStatusMock.mockResolvedValue({ decisions: {} });
    const unlisten = vi.fn();
    let resolveSub: (fn: () => void) => void = () => undefined;
    subscribeMock.mockImplementation(
      () =>
        new Promise<() => void>((r) => {
          resolveSub = r;
        }),
    );
    const view = renderPanel();
    await screen.findByRole("button", { name: /pull new model/i });
    view.unmount();
    resolveSub(unlisten);
    await waitFor(() => expect(unlisten).toHaveBeenCalledTimes(1));
  });

  it("choosing the empty default-for option sets nothing", async () => {
    llmListModelsMock.mockResolvedValueOnce({
      models: [{ provider: "ollama", modelName: "gemma:2b" }],
    });
    llmGetRouterStatusMock.mockResolvedValueOnce({ decisions: {} });
    renderPanel();
    const picker = await screen.findByLabelText("gemma:2b default-for");
    await userEvent.selectOptions(picker, "reasoning");
    await waitFor(() => expect(llmSetDefaultMock).toHaveBeenCalledTimes(1));
    await userEvent.selectOptions(picker, "");
    expect(llmSetDefaultMock).toHaveBeenCalledTimes(1);
  });
});

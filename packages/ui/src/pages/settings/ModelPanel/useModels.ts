import { useCallback, useEffect, useState } from "react";
import { useGatewayNotifications } from "../../../hooks/useGatewayNotifications";
import { createIpcClient } from "../../../ipc/client";
import type {
  JsonRpcNotification,
  LlmModelInfo,
  LlmModelLoadFailedPayload,
  LlmModelLoadPayload,
  LlmPullProgressPayload,
  LlmPullTerminalPayload,
  LlmTaskType,
} from "../../../ipc/types";
import { useNimbusStore } from "../../../store";
import { loadedKeyFor } from "./model-key";

/** The installed models with the router's status, kept current, and what can be done to one. */
export function useModels() {
  const [models, setModels] = useState<ReadonlyArray<LlmModelInfo>>([]);
  const routerStatus = useNimbusStore((s) => s.routerStatus);
  const loadedKeys = useNimbusStore((s) => s.loadedKeys);
  const activePullId = useNimbusStore((s) => s.activePullId);
  const pullProgress = useNimbusStore((s) => s.pullProgress);
  const setRouterStatus = useNimbusStore((s) => s.setRouterStatus);
  const patchLoaded = useNimbusStore((s) => s.patchLoaded);
  const upsertPullProgress = useNimbusStore((s) => s.upsertPullProgress);
  const clearPullProgress = useNimbusStore((s) => s.clearPullProgress);
  const setActivePullId = useNimbusStore((s) => s.setActivePullId);
  const connectionState = useNimbusStore((s) => s.connectionState);

  const [fetchError, setFetchError] = useState<string | null>(null);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(new Set());

  const offline = connectionState === "disconnected";

  const setBusy = useCallback((key: string, busy: boolean) => {
    setBusyKeys((keys) => {
      const next = new Set(keys);
      if (busy) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [{ models: ms }, rs] = await Promise.all([
        createIpcClient().llmListModels(),
        createIpcClient().llmGetRouterStatus(),
      ]);
      setModels(ms);
      for (const m of ms) {
        if (m.loaded !== undefined && m.provider !== "remote") {
          patchLoaded(m.provider, m.modelName, m.loaded);
        }
      }
      setRouterStatus(rs);
      setFetchError(null);
    } catch (e) {
      setFetchError((e as Error).message);
    }
  }, [patchLoaded, setRouterStatus]);

  useEffect(() => {
    refresh().catch(() => undefined);
  }, [refresh]);

  // A gateway that went away took its loads with it, and will not tell how they ended.
  useEffect(() => {
    if (offline) setBusyKeys(new Set());
  }, [offline]);

  const onNotification = useCallback(
    (n: JsonRpcNotification) => {
      if (n.method === "llm.modelLoaded") {
        const p = n.params as LlmModelLoadPayload;
        patchLoaded(p.provider, p.modelName, true);
        setBusy(loadedKeyFor(p), false);
        // Its server may have put another model out of memory to make room.
        refresh().catch(() => undefined);
        return;
      }
      if (n.method === "llm.modelLoadFailed") {
        const p = n.params as LlmModelLoadFailedPayload;
        setBusy(loadedKeyFor(p), false);
        setMemoryError(p.error);
        return;
      }
      if (n.method === "llm.modelUnloaded") {
        const p = n.params as LlmModelLoadPayload;
        patchLoaded(p.provider, p.modelName, false);
        return;
      }
      if (n.method === "llm.pullProgress") {
        const payload = n.params as LlmPullProgressPayload;
        upsertPullProgress(payload);
        return;
      }
      if (n.method === "llm.pullCompleted" || n.method === "llm.pullFailed") {
        const p = n.params as LlmPullTerminalPayload;
        clearPullProgress(p.pullId);
        setActivePullId(null);
        if (n.method === "llm.pullCompleted") refresh().catch(() => undefined);
      }
    },
    [clearPullProgress, patchLoaded, refresh, setActivePullId, setBusy, upsertPullProgress],
  );

  useGatewayNotifications(onNotification);

  /** Loads a model or unloads it. A load that is not done when the call answers keeps its row busy. */
  const onSetLoaded = useCallback(
    async (m: LlmModelInfo, load: boolean) => {
      if (m.provider !== "ollama") return;
      const key = loadedKeyFor(m);
      setBusy(key, true);
      setMemoryError(null);
      let stillLoading = false;
      try {
        if (load) {
          const { isLoaded } = await createIpcClient().llmLoadModel(m.provider, m.modelName);
          stillLoading = !isLoaded;
        } else {
          await createIpcClient().llmUnloadModel(m.provider, m.modelName);
        }
      } catch (e) {
        setMemoryError((e as Error).message);
      } finally {
        if (!stillLoading) setBusy(key, false);
      }
    },
    [setBusy],
  );

  const onSetDefault = useCallback(
    async (m: LlmModelInfo, taskType: LlmTaskType) => {
      await createIpcClient().llmSetDefault(taskType, m.provider, m.modelName);
      await refresh();
    },
    [refresh],
  );

  return {
    models,
    routerStatus,
    loadedKeys,
    activeRow: activePullId === null ? undefined : pullProgress[activePullId],
    offline,
    fetchError,
    memoryError,
    busyKeys,
    refresh,
    onSetLoaded,
    onSetDefault,
  };
}

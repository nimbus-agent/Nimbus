import { useCallback, useEffect, useState } from "react";
import { useGatewayNotifications } from "../../../hooks/useGatewayNotifications";
import { createIpcClient } from "../../../ipc/client";
import type {
  JsonRpcNotification,
  LlmModelInfo,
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
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const offline = connectionState === "disconnected";

  const refresh = useCallback(async () => {
    try {
      const [{ models: ms }, rs] = await Promise.all([
        createIpcClient().llmListModels(),
        createIpcClient().llmGetRouterStatus(),
      ]);
      setModels(ms);
      setRouterStatus(rs);
      setFetchError(null);
    } catch (e) {
      setFetchError((e as Error).message);
    }
  }, [setRouterStatus]);

  useEffect(() => {
    refresh().catch(() => undefined);
  }, [refresh]);

  const onNotification = useCallback(
    (n: JsonRpcNotification) => {
      if (n.method === "llm.modelLoaded") {
        const p = n.params as LlmModelLoadPayload;
        patchLoaded(p.provider, p.modelName, true);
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
    [clearPullProgress, patchLoaded, refresh, setActivePullId, upsertPullProgress],
  );

  useGatewayNotifications(onNotification);

  const onLoad = useCallback(async (m: LlmModelInfo) => {
    if (m.provider === "remote") return;
    const key = loadedKeyFor(m);
    setBusyKey(key);
    try {
      await createIpcClient().llmLoadModel(m.provider, m.modelName);
    } finally {
      setBusyKey(null);
    }
  }, []);

  const onUnload = useCallback(async (m: LlmModelInfo) => {
    if (m.provider === "remote") return;
    const key = loadedKeyFor(m);
    setBusyKey(key);
    try {
      await createIpcClient().llmUnloadModel(m.provider, m.modelName);
    } finally {
      setBusyKey(null);
    }
  }, []);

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
    busyKey,
    refresh,
    onLoad,
    onUnload,
    onSetDefault,
  };
}

import { useCallback, useEffect, useRef, useState } from "react";
import { useGatewayNotifications } from "../../../../hooks/useGatewayNotifications";
import { createIpcClient } from "../../../../ipc/client";
import type {
  JsonRpcNotification,
  LlmPullProgressPayload,
  LlmPullTerminalPayload,
} from "../../../../ipc/types";
import { useNimbusStore } from "../../../../store";

const STALL_MS = 15_000;

/**
 * One model pull as the dialog sees it: which runtimes answer, the progress (marked stalled after
 * 15 s of silence), and starting and cancelling it. Nothing runs while the dialog is closed.
 */
export function usePull(open: boolean) {
  const activePullId = useNimbusStore((s) => s.activePullId);
  const pullProgress = useNimbusStore((s) => s.pullProgress);
  const pullStalled = useNimbusStore((s) => s.pullStalled);
  const setActivePullId = useNimbusStore((s) => s.setActivePullId);
  const upsertPullProgress = useNimbusStore((s) => s.upsertPullProgress);
  const clearPullProgress = useNimbusStore((s) => s.clearPullProgress);
  const setPullStalled = useNimbusStore((s) => s.setPullStalled);

  const [provider, setProvider] = useState<"ollama" | "llamacpp">("ollama");
  const [modelName, setModelName] = useState("");
  const [available, setAvailable] = useState<Record<string, boolean>>({});
  // Whether this opening's status probe has answered: an empty `available` before then means
  // "not known yet", never "no runtime".
  const [statusKnown, setStatusKnown] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!open) return;
    // A reply to an earlier opening (closed before it answered) must not decide this one.
    let current = true;
    setStatusKnown(false);
    void (async () => {
      let next: Record<string, boolean>;
      try {
        next = (await createIpcClient().llmGetStatus()).available;
      } catch {
        next = { ollama: true, llamacpp: true };
      }
      if (!current) return;
      setAvailable(next);
      if (next.ollama === false && next.llamacpp === true) setProvider("llamacpp");
      setStatusKnown(true);
    })();
    return () => {
      current = false;
    };
  }, [open]);

  const onNotification = useCallback(
    (n: JsonRpcNotification) => {
      if (n.method === "llm.pullProgress") {
        const p = n.params as LlmPullProgressPayload;
        upsertPullProgress(p);
        setPullStalled(false);
        if (stallTimerRef.current !== null) clearTimeout(stallTimerRef.current);
        stallTimerRef.current = setTimeout(() => setPullStalled(true), STALL_MS);
        return;
      }
      if (n.method === "llm.pullCompleted") {
        const p = n.params as LlmPullTerminalPayload;
        clearPullProgress(p.pullId);
        setActivePullId(null);
        setPullStalled(false);
        if (stallTimerRef.current !== null) clearTimeout(stallTimerRef.current);
        return;
      }
      if (n.method === "llm.pullFailed") {
        const p = n.params as LlmPullTerminalPayload;
        clearPullProgress(p.pullId);
        setActivePullId(null);
        setPullStalled(false);
        if (stallTimerRef.current !== null) clearTimeout(stallTimerRef.current);
        setError(p.error ?? "Pull failed");
      }
    },
    [clearPullProgress, setActivePullId, setPullStalled, upsertPullProgress],
  );

  useGatewayNotifications(open ? onNotification : null);

  useEffect(() => {
    if (!open) return;
    if (activePullId !== null) {
      if (stallTimerRef.current !== null) clearTimeout(stallTimerRef.current);
      stallTimerRef.current = setTimeout(() => setPullStalled(true), STALL_MS);
    }
    return () => {
      if (stallTimerRef.current !== null) clearTimeout(stallTimerRef.current);
    };
  }, [open, activePullId, setPullStalled]);

  const onSubmit = useCallback(async () => {
    if (modelName.trim() === "") return;
    setSubmitting(true);
    setError(null);
    try {
      const { pullId } = await createIpcClient().llmPullModel(provider, modelName.trim());
      setActivePullId(pullId);
      if (stallTimerRef.current !== null) clearTimeout(stallTimerRef.current);
      stallTimerRef.current = setTimeout(() => setPullStalled(true), STALL_MS);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSubmitting(false);
    }
  }, [modelName, provider, setActivePullId, setPullStalled]);

  const onCancel = useCallback(async () => {
    if (activePullId === null) return;
    await createIpcClient().llmCancelPull(activePullId);
  }, [activePullId]);

  const noRuntime = statusKnown && available.ollama !== true && available.llamacpp !== true;

  return {
    activePullId,
    pullProgress,
    pullStalled,
    provider,
    setProvider,
    modelName,
    setModelName,
    available,
    noRuntime,
    submitting,
    error,
    onSubmit,
    onCancel,
  };
}

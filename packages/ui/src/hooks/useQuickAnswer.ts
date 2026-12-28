import { useCallback, useEffect, useRef } from "react";
import { createIpcClient } from "../ipc/client";
import type { JsonRpcNotification } from "../ipc/types";
import { useNimbusStore } from "../store";
import { useGatewayNotifications } from "./useGatewayNotifications";

/** What the gateway sends with `engine.streamToken`, `engine.streamDone` and `engine.streamError`. */
interface StreamParams {
  readonly streamId: string;
  readonly text?: string;
  readonly error?: string;
  readonly model?: string;
  readonly meta?: { readonly modelUsed?: string; readonly isLocal?: boolean };
}

function modelLabelOf({ model, meta }: StreamParams): string {
  if (model !== undefined) return model;
  if (meta?.isLocal === true) return `local · ${meta.modelUsed ?? "unknown"}`;
  return meta?.modelUsed ?? "remote";
}

export interface QuickAnswer {
  /** Asks one question, in place of the one that is still being answered. Never rejects. */
  ask: (prompt: string) => Promise<void>;
  /** Stops the model if it is still answering. Never rejects. */
  stop: () => Promise<void>;
}

/** Asks the model through the gateway; the answer, or what went wrong, goes to the store. */
export function useQuickAnswer(): QuickAnswer {
  const startStream = useNimbusStore((s) => s.startStream);
  const appendToken = useNimbusStore((s) => s.appendToken);
  const markDone = useNimbusStore((s) => s.markDone);
  const markFailed = useNimbusStore((s) => s.markFailed);
  const reset = useNimbusStore((s) => s.reset);

  /** The stream id of the question being answered, once the gateway has named it. */
  const question = useRef<Promise<string> | null>(null);
  /** What arrived before that id was known: a quick answer or error must not be lost. */
  const early = useRef<JsonRpcNotification[] | null>(null);

  const show = useCallback(
    (n: JsonRpcNotification) => {
      if (early.current !== null) {
        early.current.push(n);
        return;
      }
      if (!n.method.startsWith("engine.stream")) return;
      const p = n.params as StreamParams;
      if (p.streamId !== useNimbusStore.getState().streamId) return;
      if (n.method === "engine.streamToken") {
        appendToken(p.streamId, p.text ?? "");
        return;
      }
      question.current = null;
      if (n.method === "engine.streamDone") markDone(p.streamId, modelLabelOf(p));
      else markFailed(p.error ?? "The answer stopped with an error.");
    },
    [appendToken, markDone, markFailed],
  );
  useGatewayNotifications(show);

  // A gateway that goes away sends nothing more, not even an error.
  const connected = useNimbusStore((s) => s.connectionState === "connected");
  useEffect(() => {
    if (connected || question.current === null) return;
    question.current = null;
    markFailed("The connection to the gateway was lost before the answer was complete.");
  }, [connected, markFailed]);

  const stop = useCallback(async () => {
    const running = question.current;
    question.current = null;
    if (running === null) return;
    try {
      await createIpcClient().call("engine.cancelStream", { streamId: await running });
    } catch {
      // The question never reached the model, or the gateway is gone: nothing is left to stop.
    }
  }, []);

  const ask = useCallback(
    async (prompt: string) => {
      void stop();
      reset();
      early.current = [];
      const asked = createIpcClient()
        .call<{ streamId: string }>("engine.askStream", { input: prompt })
        .then((r) => r.streamId);
      question.current = asked;
      let failure: string | undefined;
      try {
        const streamId = await asked;
        if (question.current === asked) startStream(streamId);
      } catch (err) {
        failure = err instanceof Error ? err.message : String(err);
      }
      if (question.current !== asked) return; // stopped, or another question took its place
      const kept = early.current;
      early.current = null;
      if (failure !== undefined) {
        question.current = null;
        markFailed(failure);
        return;
      }
      for (const n of kept) show(n);
    },
    [markFailed, reset, show, startStream, stop],
  );

  return { ask, stop };
}

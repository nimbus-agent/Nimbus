import React from "react";

import type { Clock } from "./clock.ts";
import type { ModelName } from "./entries.ts";
import type { useIpc } from "./ipc-context.ts";
import type { TuiStore } from "./tui-store.ts";

type Client = ReturnType<typeof useIpc>["client"];

function isStreamTokenPayload(p: unknown): p is { streamId: string; text: string } {
  if (typeof p !== "object" || p === null) {
    return false;
  }
  const v = p as Record<string, unknown>;
  return typeof v["streamId"] === "string" && typeof v["text"] === "string";
}

function isStreamDonePayload(p: unknown): p is { streamId: string; meta?: unknown } {
  if (typeof p !== "object" || p === null) {
    return false;
  }
  const v = p as Record<string, unknown>;
  return typeof v["streamId"] === "string";
}

function isStreamErrorPayload(p: unknown): p is { streamId: string; error: string } {
  if (typeof p !== "object" || p === null) {
    return false;
  }
  const v = p as Record<string, unknown>;
  return typeof v["streamId"] === "string" && typeof v["error"] === "string";
}

/** `meta` of `engine.streamDone`. The gateway says `default` when it has no real data. */
export function modelOf(meta: unknown): ModelName | undefined {
  if (typeof meta !== "object" || meta === null) {
    return undefined;
  }
  const { modelUsed, isLocal } = meta as Record<string, unknown>;
  if (typeof modelUsed !== "string" || modelUsed === "" || modelUsed === "default") {
    return undefined;
  }
  return { name: modelUsed, isLocal: typeof isLocal === "boolean" ? isLocal : undefined };
}

/** Feeds the gateway's stream notifications into the TUI state. */
export function useGatewayEvents(client: Client, store: TuiStore, clock: Clock): void {
  React.useEffect(() => {
    client.onNotification("engine.streamToken", (p) => {
      if (isStreamTokenPayload(p)) {
        store.dispatch({ type: "stream-token", streamId: p.streamId, text: p.text });
      }
    });
    client.onNotification("engine.streamDone", (p) => {
      if (isStreamDonePayload(p)) {
        store.dispatch({
          type: "stream-done",
          streamId: p.streamId,
          at: clock.now(),
          model: modelOf(p.meta),
        });
      }
    });
    client.onNotification("engine.streamError", (p) => {
      if (isStreamErrorPayload(p)) {
        store.dispatch({ type: "stream-error", streamId: p.streamId, error: p.error });
      }
    });
  }, [client, store, clock]);
}

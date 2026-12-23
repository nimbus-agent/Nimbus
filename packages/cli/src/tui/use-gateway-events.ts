import React from "react";

import type { useIpc } from "./ipc-context.ts";
import type { tuiReducer } from "./state.ts";

type Client = ReturnType<typeof useIpc>["client"];
type Dispatch = React.Dispatch<Parameters<typeof tuiReducer>[1]>;

function isStreamTokenPayload(p: unknown): p is { streamId: string; text: string } {
  if (typeof p !== "object" || p === null) {
    return false;
  }
  const v = p as Record<string, unknown>;
  return typeof v["streamId"] === "string" && typeof v["text"] === "string";
}

function isStreamDonePayload(p: unknown): p is { streamId: string } {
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

/** Feeds the gateway's stream notifications into the TUI state. */
export function useGatewayEvents(client: Client, dispatch: Dispatch): void {
  React.useEffect(() => {
    client.onNotification("engine.streamToken", (p) => {
      if (isStreamTokenPayload(p)) {
        dispatch({ type: "stream-token", streamId: p.streamId, text: p.text });
      }
    });
    client.onNotification("engine.streamDone", (p) => {
      if (isStreamDonePayload(p)) {
        dispatch({ type: "stream-done", streamId: p.streamId });
      }
    });
    client.onNotification("engine.streamError", (p) => {
      if (isStreamErrorPayload(p)) {
        dispatch({ type: "stream-error", streamId: p.streamId, error: p.error });
      }
    });
  }, [client, dispatch]);
}

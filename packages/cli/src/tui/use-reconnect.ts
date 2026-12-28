import React from "react";

import { RECONNECT_BACKOFF_MS } from "./constants.ts";
import type { useIpc } from "./ipc-context.ts";
import type { TuiMode } from "./state.ts";
import type { TuiStore } from "./tui-store.ts";

type Client = ReturnType<typeof useIpc>["client"];
type Dispatch = TuiStore["dispatch"];

/** A gateway that goes away mid-answer sends nothing more: the transport's close says so. */
export function useDisconnectOnClose(client: Client, dispatch: Dispatch): void {
  React.useEffect(() => {
    // Not called for the app's own `disconnect()`.
    const closed = (): void => {
      dispatch({ type: "disconnect" });
    };
    client.onClose(closed);
    return () => {
      client.offClose(closed);
    };
  }, [client, dispatch]);
}

/** While the mode is `disconnected`, retries the connection with backoff until it succeeds. */
export function useReconnect(client: Client, mode: TuiMode, dispatch: Dispatch): void {
  const reconnectAttemptRef = React.useRef(0);

  React.useEffect(() => {
    if (mode !== "disconnected") {
      reconnectAttemptRef.current = 0;
      return undefined;
    }
    let cancelled = false;
    const attempt = async (): Promise<void> => {
      if (cancelled) {
        return;
      }
      const delay =
        RECONNECT_BACKOFF_MS[
          Math.min(reconnectAttemptRef.current, RECONNECT_BACKOFF_MS.length - 1)
        ] ?? 30_000;
      await new Promise((r) => setTimeout(r, delay));
      if (cancelled) {
        return;
      }
      try {
        await client.connect();
        dispatch({ type: "reconnect" });
      } catch {
        reconnectAttemptRef.current += 1;
        void attempt();
      }
    };
    void attempt();
    return () => {
      cancelled = true;
    };
  }, [mode, client, dispatch]);
}

import React from "react";

import { RECONNECT_BACKOFF_MS } from "./constants.ts";
import type { useIpc } from "./ipc-context.ts";
import type { TuiState, tuiReducer } from "./state.ts";

type Client = ReturnType<typeof useIpc>["client"];
type Dispatch = React.Dispatch<Parameters<typeof tuiReducer>[1]>;

/** While the mode is `disconnected`, retries the connection with backoff until it succeeds. */
export function useReconnect(client: Client, mode: TuiState["mode"], dispatch: Dispatch): void {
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

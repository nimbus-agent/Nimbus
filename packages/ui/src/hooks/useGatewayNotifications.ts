import { useEffect } from "react";
import { createIpcClient } from "../ipc/client";
import type { JsonRpcNotification } from "../ipc/types";

/**
 * Hands every gateway notification to `handler` while mounted; `null` subscribes to nothing. A
 * subscription that resolves after the effect was torn down is closed at once.
 */
export function useGatewayNotifications(handler: ((n: JsonRpcNotification) => void) | null): void {
  useEffect(() => {
    if (handler === null) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    createIpcClient()
      .subscribe(handler)
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [handler]);
}

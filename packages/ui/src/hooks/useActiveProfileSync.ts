import { useCallback, useEffect } from "react";
import { createIpcClient } from "../ipc/client";
import { useNimbusStore } from "../store";
import { useIpcSubscription } from "./useIpcSubscription";

/**
 * Keeps the store's active profile (which the page header's pill shows) in step with the gateway:
 * read on every connect, since a profile switch restarts the gateway, and again on each
 * `profile://switched`, which a switch from the CLI raises too. Failures leave the last value.
 */
export function useActiveProfileSync(): void {
  const connectionState = useNimbusStore((s) => s.connectionState);
  const setProfileList = useNimbusStore((s) => s.setProfileList);

  const refresh = useCallback(() => {
    createIpcClient()
      .profileList()
      .then(setProfileList)
      .catch(() => undefined);
  }, [setProfileList]);

  useEffect(() => {
    if (connectionState === "connected") refresh();
  }, [connectionState, refresh]);

  useIpcSubscription<unknown>("profile://switched", refresh);
}

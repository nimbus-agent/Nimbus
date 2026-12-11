import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { ConnectionState } from "./types";

const BRIDGE_STATES: ReadonlySet<unknown> = new Set(["connecting", "connected", "disconnected"]);

/**
 * Follow the bridge's connection state. `gateway://connection-state` fires only on a change, so
 * when the bridge announced its state before this window listened (the app relaunched against a
 * gateway that was already running, or a reload) no event would ever come. Once listening, it
 * asks the bridge for the state it last announced (`gateway_connection_state`) without waiting
 * for the answer; an event that arrives first wins, being newer, and nothing is delivered after
 * the returned function stops the subscription.
 */
export async function listenConnectionState(
  handler: (s: ConnectionState) => void,
): Promise<() => void> {
  let heard = false;
  let stopped = false;
  const unlisten = await listen<ConnectionState>("gateway://connection-state", (evt) => {
    heard = true;
    handler(evt.payload);
  });
  Promise.resolve()
    // Skip the round trip when an event or the caller's stop came first.
    .then(() => (heard || stopped ? null : invoke<unknown>("gateway_connection_state")))
    .then(
      (now) => {
        if (!heard && !stopped && BRIDGE_STATES.has(now)) handler(now as ConnectionState);
      },
      // An older bridge without the command: the next change still arrives as an event.
      () => undefined,
    );
  return () => {
    stopped = true;
    unlisten();
  };
}

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { ConnectionState } from "./types";

/**
 * Follow the bridge's connection state. `gateway://connection-state` fires only on a change, so
 * when the bridge connected before this window listened (the app relaunched against a gateway
 * that was already running, or a reload) no event would ever come. After it starts listening it
 * asks the bridge once (`gateway_connection_state`); an event that arrives first wins, being newer.
 */
export async function listenConnectionState(
  handler: (s: ConnectionState) => void,
): Promise<() => void> {
  let heard = false;
  const unlisten = await listen<ConnectionState>("gateway://connection-state", (evt) => {
    heard = true;
    handler(evt.payload);
  });
  let now: unknown = null;
  try {
    now = await invoke<unknown>("gateway_connection_state");
  } catch {
    // An older bridge without the command: the next change still arrives as an event.
  }
  if (!heard && (now === "connected" || now === "connecting")) handler(now);
  return unlisten;
}

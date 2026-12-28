import { failBriefsForClient } from "../lib/agent-brief-request.ts";
import {
  type ClosableClient,
  type IpcCallable,
  type NotifyingClient,
  supportsClose,
  supportsNotifications,
} from "./client-surface.ts";
import { isDisconnectError } from "./errors.ts";

/**
 * Wrap a raw client so a transport-dead call invalidates the cache, forcing the next getClient to
 * reconnect.
 *
 * The wrapper is what `getClient()` hands out, so it is also what every consumer sees — and the
 * agent tools need `onNotification` to receive `<agent>.briefReady`. A wrapper that forwarded only
 * `call`/`disconnect` would leave `supportsNotifications` false on the ONLY object the tools ever
 * touch, and all eleven agent tools would report an incapable transport on a perfectly healthy
 * connection.
 *
 * So EVERY handler-registration method is forwarded, symmetrically and conditionally — a wrapper
 * that silently lacks a capability its raw client has is the whole bug class, and forwarding only
 * the one member that happens to be needed today just relocates it one call site away. Conditional
 * rather than required, so a `ConnectionEnv.connect` implementation with none of them still yields
 * a usable client for the request/response tools.
 */
export function makeReconnectingClient(raw: IpcCallable, invalidate: () => void): IpcCallable {
  const wrapper: IpcCallable & Partial<NotifyingClient> & Partial<ClosableClient> = {
    async call<T>(method: string, params?: unknown): Promise<T> {
      try {
        return await raw.call<T>(method, params);
      } catch (e) {
        if (isDisconnectError(e)) {
          // `wrapper`, never `raw` — the brief router is keyed on what getClient() returned.
          failBriefsForClient(wrapper, e);
          invalidate();
          void raw.disconnect().catch(() => {});
        }
        throw e;
      }
    },
    disconnect(): Promise<void> {
      return raw.disconnect();
    },
  };
  if (supportsNotifications(raw)) {
    wrapper.onNotification = (method: string, handler: (params: unknown) => void): void => {
      raw.onNotification(method, handler);
    };
    const rawOff = raw.offNotification;
    if (rawOff !== undefined) {
      wrapper.offNotification = (method: string, handler: (params: unknown) => void): void => {
        rawOff.call(raw, method, handler);
      };
    }
  }
  if (supportsClose(raw)) {
    wrapper.onClose = (handler: (err: Error) => void): void => {
      raw.onClose(handler);
    };
    wrapper.offClose = (handler: (err: Error) => void): void => {
      raw.offClose(handler);
    };
  }
  return wrapper;
}

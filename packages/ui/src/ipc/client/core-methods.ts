/** The raw call, the subscriptions and the consent answer. */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { listenConnectionState } from "../connection-state";
import type { JsonRpcNotification } from "../types";
import type { NimbusIpcClient } from "./client-types";
import { parseError } from "./replies";

export const coreMethods: Pick<
  NimbusIpcClient,
  "call" | "subscribe" | "onConnectionState" | "consentRespond"
> &
  ThisType<NimbusIpcClient> = {
  async call<TResult>(method: string, params: unknown = null): Promise<TResult> {
    try {
      const result = await invoke<TResult>("rpc_call", { method, params });
      return result;
    } catch (err) {
      throw parseError(err);
    }
  },
  async subscribe(handler): Promise<() => void> {
    return listen<JsonRpcNotification>("gateway://notification", (evt) => handler(evt.payload));
  },
  async onConnectionState(handler): Promise<() => void> {
    return listenConnectionState(handler);
  },
  async consentRespond(requestId: string, approved: boolean, typed?: string): Promise<void> {
    await this.call<unknown>("consent.respond", {
      requestId,
      approved,
      // SA1: the desktop popup is a person answering (spec 6.1).
      answerSource: "human",
      ...(typed === undefined ? {} : { typed }),
    });
    await invoke("hitl_resolved", { requestId, approved });
  },
};

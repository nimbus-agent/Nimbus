// The send of the prompts for running code (I33), for creating or saving a generated tool (I39, I40)
// and for what colleagues ask (I17, I20, I21, I24): only to the connections that may answer them, the
// kinds `OWNER_WRITE_BY_KIND` allows (`cli`, `ui`; I63). A prompt carries the whole code, or what a
// colleague wants to use, so it is never broadcast.
import { OWNER_WRITE_BY_KIND } from "../../ipc/_lib/owner-kinds.ts";
import type { ClientKind } from "../../ipc/server/client-kind.ts";
import type { IPCServer } from "../../ipc/types.ts";
import type { ConsentBroadcast } from "../../util/consent-broker.ts";
import { asBroadcastParams } from "./broadcast-params.ts";

/** The IPC server's send to every connection of one declared kind. */
export type KindNotifier = Pick<IPCServer, "notifyKind">;

const OWNER_WRITE_KINDS = (Object.keys(OWNER_WRITE_BY_KIND) as ClientKind[]).filter(
  (kind) => OWNER_WRITE_BY_KIND[kind],
);

export function ownerPromptSend(ipc: KindNotifier): ConsentBroadcast {
  return (method, params) => {
    for (const kind of OWNER_WRITE_KINDS) ipc.notifyKind(kind, method, asBroadcastParams(params));
  };
}

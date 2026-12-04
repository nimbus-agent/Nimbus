import { RpcMethodError } from "../server/rpc-error.ts";

/**
 * The I62 refusal: a secret-carrying IPC method on a connection that has not completed the
 * key-file proof. Fixed text, never an echo of params; the hint names the fix.
 */
export function channelUnproven(): RpcMethodError {
  return new RpcMethodError(-32000, "ERR_CHANNEL_UNPROVEN", {
    hint: "Prove the gateway first (session.prove, then session.proveClient). Upgrade @nimbus-dev/client to 0.21 or later, or the Nimbus CLI or desktop app to v12.",
  });
}

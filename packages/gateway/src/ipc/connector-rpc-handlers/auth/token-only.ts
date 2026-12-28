/** `connector.auth` for a service that stores one token, built from a spec rather than written out. */

import type { ConnectorServiceId } from "../../../connectors/connector-catalog.ts";
import {
  type ConnectorSecretKeyOf,
  writeConnectorSecret,
} from "../../../connectors/connector-vault.ts";
import { ConnectorRpcError } from "../../connector-rpc-shared.ts";
import { registerAndSucceed } from "../auth-verify.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "../context.ts";
import { aliasedStringField } from "./request-fields.ts";

export type PatConnectorAuthHandler = (ctx: ConnectorRpcHandlerContext) => Promise<ConnectorRpcHit>;

/** A connector whose `connector.auth` stores ONE token under ONE Vault key. */
interface TokenOnlyAuthSpec<S extends ConnectorServiceId> {
  readonly serviceId: S;
  /** Request fields that may carry the token, in precedence order. */
  readonly tokenFields: readonly [string, ...string[]];
  /** Stored as `<serviceId>.<secretKey>`. */
  readonly secretKey: ConnectorSecretKeyOf<S>;
  /** The `-32602` refusal when the token read via `aliasedStringField` comes back blank. */
  readonly missingTokenMessage: string;
}

/**
 * The handler for a {@link TokenOnlyAuthSpec} connector. None of these services has a pre-store
 * credential probe, so nothing is probed here; one that gains a probe needs its own handler, with
 * `verifyBeforeStore` ahead of the write. auth.vault-plans.test.ts walks `CREDENTIAL_PROBES` and
 * fails when a probed service reaches its first write without probing, so registering a probe for a
 * service still built here is caught rather than silently never run.
 */
export function tokenOnlyConnectorAuth<S extends ConnectorServiceId>(
  spec: TokenOnlyAuthSpec<S>,
): PatConnectorAuthHandler {
  return async (ctx) => {
    const token = aliasedStringField(ctx.rec, spec.tokenFields);
    if (token === "") {
      throw new ConnectorRpcError(-32602, spec.missingTokenMessage);
    }
    await writeConnectorSecret(ctx.vault, spec.serviceId, spec.secretKey, token);
    return registerAndSucceed(ctx.localIndex, spec.serviceId);
  };
}

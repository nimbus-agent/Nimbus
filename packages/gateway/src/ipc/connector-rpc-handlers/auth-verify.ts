// The shared tail of `connector.auth` PAT handlers: probe a credential before it is stored (I29: one
// egress row before the probe request), then register the service and report success. Split out of
// `auth.ts` so handlers in their own files (`auth-backstage.ts`) can use it without an import cycle.

import type { ConnectorServiceId } from "../../connectors/connector-catalog.ts";
import { hasCredentialProbe, runCredentialProbe } from "../../connectors/credential-probe.ts";
import { recordSyncEgress } from "../../egress/sync-egress.ts";
import type { LocalIndex } from "../../index/local-index.ts";
import { ConnectorRpcError } from "../connector-rpc-shared.ts";
import { registerConnectorWithCompanions } from "./auth-register.ts";
import type { ConnectorRpcHandlerContext, ConnectorRpcHit } from "./context.ts";

export type VerifiedState = "verified" | "unverified" | null;

export function authSuccess(
  id: ConnectorServiceId,
  verified: VerifiedState = null,
  scopes: readonly string[] = [],
): ConnectorRpcHit {
  return {
    kind: "hit",
    value: {
      ok: true,
      serviceId: id,
      scopesGranted: [...scopes],
      verified,
    },
  };
}

/**
 * The tail a PAT/secret handler ends on once its Vault writes are done: register the service's
 * sync schedule at its default interval, then report success. Callers reach it only AFTER their
 * writes, and so after any `verifyBeforeStore` probe — a rejected credential registers nothing.
 * github registers two services on one timestamp and keeps its own tail.
 */
export function registerAndSucceed(
  localIndex: LocalIndex,
  id: ConnectorServiceId,
  verified: VerifiedState = null,
): ConnectorRpcHit {
  registerConnectorWithCompanions(localIndex, id);
  return authSuccess(id, verified);
}

/** The I29 row of a sign-in's own request: appended before it, and a failed append stops it. */
export function appendProbeRow(
  ctx: ConnectorRpcHandlerContext,
  serviceId: ConnectorServiceId,
): void {
  if (ctx.appendProbeEgress !== undefined) {
    ctx.appendProbeEgress(serviceId);
    return;
  }
  recordSyncEgress(ctx.localIndex.getDatabase(), {
    destination: serviceId,
    method: "connector.credentialProbe",
    now: Date.now(),
  });
}

/**
 * Probe `creds` BEFORE anything is written, and clear a stuck `unauthenticated`
 * health state when — and only when — the provider confirms the credential.
 *
 * Ordering is the contract: probing in-hand credentials before the first
 * `writeConnectorSecret` is what makes "nothing was stored" true, and is what
 * stops a typo'd token clobbering a working stored one. Throwing here aborts the
 * handler before any write.
 *
 * I29: when the service HAS a probe, one `sync`-class egress row (`connector.credentialProbe`,
 * destination = the service id) is appended BEFORE the request. An append failure throws, so the
 * probe never runs and nothing is stored — the same fail-closed shape as every other appender. A
 * service with no probe makes no request and appends nothing.
 */
export async function verifyBeforeStoreWithScopes(
  ctx: ConnectorRpcHandlerContext,
  serviceId: ConnectorServiceId,
  creds: Record<string, string>,
): Promise<{ readonly state: VerifiedState; readonly scopes: readonly string[] }> {
  if (hasCredentialProbe(serviceId)) appendProbeRow(ctx, serviceId);
  const probe = ctx.runCredentialProbe ?? runCredentialProbe;
  const verdict = await probe(serviceId, creds);
  if (verdict === null) {
    return { state: null, scopes: [] };
  }
  if (verdict.kind === "rejected") {
    // Names the service and the status ONLY. A provider body or request URL can
    // carry the credential or the Vault-stored base_url.
    throw new ConnectorRpcError(
      -32602,
      `${serviceId} rejected the credential (HTTP ${String(verdict.httpStatus)}). Nothing was stored.`,
    );
  }
  if (verdict.kind === "valid") {
    ctx.localIndex.markConnectorReauthenticated(serviceId);
    return { state: "verified", scopes: verdict.scopes ?? [] };
  }
  return { state: "unverified", scopes: [] };
}

export async function verifyBeforeStore(
  ctx: ConnectorRpcHandlerContext,
  serviceId: ConnectorServiceId,
  creds: Record<string, string>,
): Promise<VerifiedState> {
  return (await verifyBeforeStoreWithScopes(ctx, serviceId, creds)).state;
}

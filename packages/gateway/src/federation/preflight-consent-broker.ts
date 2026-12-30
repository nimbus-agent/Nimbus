import { ConsentBroker } from "../util/consent-broker.ts";

/** What the owner is shown before a colleague's request runs the command from this computer. */
export interface PreflightApprovalInput {
  readonly peerId: string;
  readonly namespace: string;
  readonly ref: string;
  /** The first names of what changed; the command gets all of them. */
  readonly changedSurface: readonly string[];
  readonly changedCount: number;
  /** The colleague's own words. */
  readonly purpose: string;
  /** From this computer's configuration, never from the colleague, who is not told either of them. */
  readonly command: string;
  readonly cwd: string;
}

/**
 * Owner-approval round-trip for an inbound preflight request (I24): broadcasts
 * `federation.preflightRequest` and resolves when the owner answers via `federation.preflightRespond`
 * → `respond` (fail-closed on TTL). Thin binding over the shared {@link ConsentBroker}.
 */
export class PreflightConsentBroker extends ConsentBroker<PreflightApprovalInput> {
  constructor() {
    super("federation.preflightRequest");
  }
}

/** Process singleton shared by the local dispatcher and the LAN onMessage path. */
export const preflightConsent = new PreflightConsentBroker();

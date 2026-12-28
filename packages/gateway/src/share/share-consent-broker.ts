import { ConsentBroker } from "../util/consent-broker.ts";

export interface ShareApprovalInput {
  readonly sessionId: string;
  readonly kind: string;
  readonly preview: unknown;
  readonly redactionSet: readonly string[];
  readonly sink: string;
  /** Where the share goes, shown to the owner: a file path (null: no file), an http host, a peer. */
  readonly destination: string | null;
  /** The share being forwarded (a forward only), so the CLI that asked can tell its request apart. */
  readonly contentHash?: string;
}

/**
 * Owner-approval round-trip for an outbound share publish (I27): sends `share.approvalRequest` to the
 * connection that raised it (`platform/assemble/share-consent-wiring.ts`) and resolves when the owner
 * answers via `share.approvalRespond` → `respondIf` (fail-closed on TTL and on disconnect).
 * Thin binding over the shared {@link ConsentBroker}; mirrors `federation/preflight-consent-broker.ts`.
 */
export class ShareConsentBroker extends ConsentBroker<ShareApprovalInput> {
  constructor() {
    super("share.approvalRequest");
  }
}

/** Process singleton shared by the local dispatcher and the share-gate path. */
export const shareConsent = new ShareConsentBroker();

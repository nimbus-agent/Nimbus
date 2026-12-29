import { ConsentBroker } from "../util/consent-broker.ts";

export interface ConsentRequestInput {
  readonly peerId: string;
  readonly namespace: string;
  readonly purpose: string;
  readonly role: string;
}

/**
 * Owner-consent round-trip for an inbound federated query (I17): broadcasts
 * `federation.consentRequest` and resolves when the owner answers via `federation.consentRespond` →
 * `respond`. An unanswered request ends as `no_answer`, which `query-gate.ts` records as a timeout and
 * never remembers as the owner's no. Thin binding over the shared {@link ConsentBroker}.
 */
export class FederationConsentBroker extends ConsentBroker<ConsentRequestInput> {
  constructor() {
    super("federation.consentRequest");
  }
}

/** Process singleton shared by the local dispatcher and the LAN onMessage path. */
export const federationConsent = new FederationConsentBroker();

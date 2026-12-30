import { ConsentBroker } from "../util/consent-broker.ts";

/** What the person at this gateway decides for somebody who is not at this computer. */
export type DelegatedApprovalInput =
  /** As a colleague's delegate (I20). Their gateway sends the type of the action, never its content. */
  | { readonly source: "delegated"; readonly peerId: string; readonly actionType: string }
  /** For the chat bot, when the approval in the chat did not count: this gateway's own prompt. */
  | { readonly source: "chat"; readonly prompt: string };

/**
 * Asks with `federation.approvalRequest`; the answer comes with `federation.approvalRespond` →
 * `respond`. Silence is `no_answer` and never a no: a colleague's gateway then asks its own owner.
 * Thin binding over the shared {@link ConsentBroker}.
 */
export class DelegatedApprovalBroker extends ConsentBroker<DelegatedApprovalInput> {
  constructor() {
    super("federation.approvalRequest");
  }
}

/** Process singleton shared by the LAN answering path, the chat bot and the local handler. */
export const delegatedApprovalBroker = new DelegatedApprovalBroker();

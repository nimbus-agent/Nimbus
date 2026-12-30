/** What colleagues ask the person at this gateway, whatever it is about: one list of the brokers. */
import { delegatedApprovalBroker } from "../engine/delegated-approval-broker.ts";
import { quorumCoordinator } from "../engine/quorum/quorum-singleton.ts";
import type { WaitingRequest } from "../util/consent-broker.ts";
import { federationConsent } from "./consent-broker.ts";
import { preflightConsent } from "./preflight-consent-broker.ts";
import { scheduleConsent } from "./schedule-consent-broker.ts";

export const TEAM_REQUEST_BROKERS = [
  federationConsent, // read a namespace (I17), or erase what somebody contributed
  preflightConsent, // run a preflight command (I24)
  scheduleConsent, // free/busy (I17 (b))
  quorumCoordinator, // use a team credential (I21)
  delegatedApprovalBroker, // decide as a colleague's delegate (I20), or for the chat bot
] as const;

/** Every request that still waits for an answer; the one that ends first comes first. */
export function waitingTeamRequests(): WaitingRequest[] {
  return TEAM_REQUEST_BROKERS.flatMap((b) => b.pendingRequests()).sort(
    (a, b) => a.params.expiresAtMs - b.params.expiresAtMs,
  );
}

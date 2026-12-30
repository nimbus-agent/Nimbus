/** One request of each kind that colleagues can send, raised on the gateway's own brokers. */
import { delegatedApprovalBroker } from "../../engine/delegated-approval-broker.ts";
import type { QuorumVote } from "../../engine/quorum/quorum-coordinator.ts";
import { quorumCoordinator } from "../../engine/quorum/quorum-singleton.ts";
import { federationConsent } from "../consent-broker.ts";
import { type PreflightApprovalInput, preflightConsent } from "../preflight-consent-broker.ts";
import { scheduleConsent } from "../schedule-consent-broker.ts";

const peerId = "peer:asker";

export const PREFLIGHT_QUESTION: PreflightApprovalInput = {
  peerId,
  namespace: "payments",
  ref: "v1.4.2",
  changedSurface: ["chargeCard"],
  changedCount: 1,
  purpose: "release",
  command: "bun test",
  cwd: "/work/payments",
};

export const VOTE: QuorumVote = {
  peerId,
  entry: "prod-warehouse",
  toolId: "warehouse_query",
  purpose: "monthly numbers",
  inputs: '{"sql":"select 1"}',
  approversNeeded: 1,
};

/** By the method it is sent under: raises the request for `ms`. A yes resolves it to `approved`. */
export const RAISE_TEAM_REQUEST: Readonly<Record<string, (ms: number) => Promise<string>>> = {
  "federation.consentRequest": (ms) =>
    federationConsent.requestVerdict(
      { peerId, namespace: "team-a", purpose: "release review", role: "viewer" },
      ms,
    ),
  "federation.preflightRequest": (ms) => preflightConsent.requestVerdict(PREFLIGHT_QUESTION, ms),
  "federation.scheduleRequest": (ms) =>
    scheduleConsent.requestVerdict({ peerId, fromMs: 1, toMs: 2 }, ms),
  "federation.quorumRequest": async (ms) => (await quorumCoordinator.collect(VOTE, { ms })).outcome,
  "federation.approvalRequest": (ms) =>
    delegatedApprovalBroker.requestVerdict(
      { source: "delegated", peerId, actionType: "slack.message.post" },
      ms,
    ),
};

/** Ends whatever a test left waiting, and takes the brokers' sends away. */
export function resetTeamRequests(): void {
  for (const b of [federationConsent, preflightConsent, scheduleConsent, delegatedApprovalBroker]) {
    b.clear();
    b.setBroadcast(() => {});
  }
  for (const id of quorumCoordinator.pendingIds()) quorumCoordinator.respond(id, "self", false);
  quorumCoordinator.setBroadcast(() => {});
}

/**
 * I63 — what colleagues ask (I17, I20, I21, I24) is shown by the terminal and the desktop app, and only
 * they can answer it. The answers go through the router, so the kind is the one the connection declared.
 * Who receives the questions over a real socket: `ipc/server/team-prompts-kind.ipc.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { readAssembleFamily } from "../../test/helpers/security-invariants.ts";
import { InMemoryDiscoveryProvider } from "../federation/discovery.ts";
import { PeerPairing } from "../federation/peer-pairing.ts";
import { waitingTeamRequests } from "../federation/team-requests.ts";
import {
  RAISE_TEAM_REQUEST,
  resetTeamRequests,
} from "../federation/testing/team-requests.test-helpers.ts";
import { OWNER_WRITE_BY_KIND } from "../ipc/_lib/owner-kinds.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";
import { tryDispatchPhase4Rpc } from "../ipc/server/dispatchers.ts";
import {
  harness,
  setupDispatchersWiringTests,
} from "../ipc/server/testing/dispatchers-wiring.test-helpers.ts";

const KINDS = Object.keys(OWNER_WRITE_BY_KIND) as ClientKind[];
const OWNERS: readonly ClientKind[] = ["cli", "ui"];
const OTHERS = KINDS.filter((k) => !OWNERS.includes(k));

/** Written out here, so that a new question, or another way to answer one, changes this test too. */
const ANSWERED_BY: Readonly<Record<string, string>> = {
  "federation.consentRequest": "federation.consentRespond",
  "federation.preflightRequest": "federation.preflightRespond",
  "federation.scheduleRequest": "scheduling.respond",
  "federation.quorumRequest": "federation.quorumRespond",
  "federation.approvalRequest": "federation.approvalRespond",
};

const { freshIndex } = setupDispatchersWiringTests();
afterEach(resetTeamRequests);

/** An answer from a connection that declared `kind`. */
function answerAs(kind: ClientKind, method: string, approved: boolean): Promise<unknown> {
  const localIndex = freshIndex();
  const federationDiscovery = new InMemoryDiscoveryProvider([]);
  const federationPairing = new PeerPairing(localIndex);
  const options = { localIndex, federationDiscovery, federationPairing };
  const { ctx } = harness(options, "disconnected", kind);
  const requestId = waitingTeamRequests()[0]?.params.requestId;
  const params = { requestId, approved, answerSource: "human" };
  return tryDispatchPhase4Rpc(ctx, method, params, "c1");
}

describe("I63 — only the terminal and the desktop app answer what colleagues ask", () => {
  test("every question a colleague can send is here, and so is every kind of connection", () => {
    expect(Object.keys(ANSWERED_BY).sort()).toEqual(Object.keys(RAISE_TEAM_REQUEST).sort());
    expect(OTHERS).toContain("editor");
    expect(OTHERS).toContain("mcp");
    expect(OTHERS).toContain("unknown");
  });

  test.each(Object.entries(ANSWERED_BY))("%s", async (request, respond) => {
    const raise = RAISE_TEAM_REQUEST[request];
    for (const kind of OWNERS) {
      for (const approved of [true, false]) {
        const verdict = raise?.(60_000);
        const asked = waitingTeamRequests();
        for (const other of OTHERS) {
          const refused = (await answerAs(other, respond, true).catch((e: unknown) => e)) as {
            rpcCode?: number;
            message?: string;
          };
          expect(refused.rpcCode, other).toBe(-32000);
          expect(refused.message, other).toMatch(/^ERR_(FEDERATION|SCHEDULING)_FORBIDDEN_CLIENT: /);
          expect(waitingTeamRequests(), other).toEqual(asked);
        }
        expect(await answerAs(kind, respond, approved), kind).toMatchObject({ matched: true });
        expect(await verdict, kind).toBe(approved ? "approved" : "denied");
      }
    }
  });

  test("source pins: the questions are bound to the owner's send, for all brokers at once", async () => {
    const family = Object.values(await readAssembleFamily())
      .map((text) => stripComments(text))
      .join("\n");
    const count = (text: string) => family.split(text).length - 1;
    expect(
      count(
        "for (const broker of TEAM_REQUEST_BROKERS) broker.setBroadcast(ownerPromptSend(ipc));",
      ),
    ).toBe(1);
    // The chat bot's own question uses the same broker, also where no colleague is paired.
    expect(count("delegatedApprovalBroker.setBroadcast(ownerPromptSend(ipc));")).toBe(1);
    const own =
      /\b(broker|federationConsent|preflightConsent|scheduleConsent|quorumCoordinator|delegatedApprovalBroker)\.setBroadcast\(/g;
    expect(family.match(own)).toHaveLength(2);
  });
});

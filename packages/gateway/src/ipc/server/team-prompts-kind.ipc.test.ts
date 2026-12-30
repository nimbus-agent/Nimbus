/**
 * What colleagues ask, over the real IPC server: all five questions reach the connections that
 * declared `cli` or `ui` and no other, and only those connections can answer them (I63).
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";

import { InMemoryDiscoveryProvider } from "../../federation/discovery.ts";
import { PeerPairing } from "../../federation/peer-pairing.ts";
import {
  RAISE_TEAM_REQUEST,
  resetTeamRequests,
} from "../../federation/testing/team-requests.test-helpers.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { bindChatopsLocalConsent } from "../../platform/assemble/chatops-boot.ts";
import { bindFederationPrompts } from "../../platform/assemble/federation-boot.ts";
import { createMockVault } from "../../vault/mock.ts";
import {
  expectOnlyTheOwnerAnswers,
  type OwnerPrompt,
  ownListenPath,
} from "../testing/owner-prompts.test-helpers.ts";
import { openSockets } from "../testing/server-connections.test-helpers.ts";
import type { IPCServer } from "../types.ts";
import { createIpcServer } from "./server.ts";

const servers: IPCServer[] = [];
const dirs: string[] = [];
const dbs: Database[] = [];

afterEach(async () => {
  for (const sock of openSockets.splice(0)) sock.destroy();
  for (const server of servers.splice(0)) await server.stop();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  resetTeamRequests();
});

/** A server whose prompts are bound the way the gateway's start binds them. */
async function boot(federation = true): Promise<{ path: string; server: IPCServer }> {
  const db = new Database(":memory:");
  dbs.push(db);
  LocalIndex.ensureSchema(db);
  const localIndex = new LocalIndex(db);
  const listenPath = ownListenPath(dirs);
  const server = createIpcServer({
    listenPath,
    vault: createMockVault(),
    version: "0.0.0-test",
    localIndex,
    ...(federation
      ? {
          federationDiscovery: new InMemoryDiscoveryProvider([]),
          federationPairing: new PeerPairing(localIndex),
        }
      : {}),
  });
  servers.push(server);
  await server.start();
  bindFederationPrompts(server, federation ? ({} as never) : undefined);
  return { path: listenPath, server };
}

/** How the person here answers each question. */
const ANSWERS: ReadonlyArray<Omit<OwnerPrompt, "raise">> = [
  {
    request: "federation.consentRequest",
    respond: "federation.consentRespond",
    refusal: "ERR_FEDERATION_FORBIDDEN_CLIENT",
  },
  {
    request: "federation.preflightRequest",
    respond: "federation.preflightRespond",
    refusal: "ERR_FEDERATION_FORBIDDEN_CLIENT",
  },
  {
    request: "federation.scheduleRequest",
    respond: "scheduling.respond",
    refusal: "ERR_SCHEDULING_FORBIDDEN_CLIENT",
    more: { answerSource: "human" },
  },
  {
    request: "federation.quorumRequest",
    respond: "federation.quorumRespond",
    refusal: "ERR_FEDERATION_FORBIDDEN_CLIENT",
  },
  {
    request: "federation.approvalRequest",
    respond: "federation.approvalRespond",
    refusal: "ERR_FEDERATION_FORBIDDEN_CLIENT",
  },
];

describe("I63 over the real server: who sees and who answers what colleagues ask", () => {
  test("the five questions are all there are", () => {
    expect(ANSWERS.map((a) => a.request).sort()).toEqual(Object.keys(RAISE_TEAM_REQUEST).sort());
  });

  test.each(ANSWERS)("$request", async (answer) => {
    const raise = () => Promise.resolve(RAISE_TEAM_REQUEST[answer.request]?.(60_000));
    await expectOnlyTheOwnerAnswers((await boot()).path, { ...answer, raise });
  });

  test("the chat bot's question is answered the same way, also with federation off", async () => {
    const { path, server } = await boot(false);
    const ask: Array<(prompt: string) => Promise<unknown>> = [];
    const bot = {
      bindLocalConsent: (fn: (prompt: string) => Promise<unknown>) => ask.push(fn),
      service: { start: () => Promise.resolve() },
    };
    bindChatopsLocalConsent(server, bot as never, { warn: () => {} } as never);
    await expectOnlyTheOwnerAnswers(path, {
      request: "federation.approvalRequest",
      respond: "federation.approvalRespond",
      refusal: "ERR_FEDERATION_FORBIDDEN_CLIENT",
      raise: async () => {
        const answer = (await ask[0]?.("Post the release note?")) as { approved: boolean };
        return answer.approved ? "approved" : "denied";
      },
    });
  });
});

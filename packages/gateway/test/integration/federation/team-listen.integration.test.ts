/**
 * `nimbus team listen` the way a person uses it: the real program, connected to the gateway's own server,
 * answered by keys. The gateway sent three of the five questions for months and no program showed them,
 * so only a test with both real ends can say that they arrive, and that the key reaches who asked.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { platformEnv } from "../../../../cli/test/helpers/isolate-platform-env.ts";
import { federationConsent } from "../../../src/federation/consent-broker.ts";
import { InMemoryDiscoveryProvider } from "../../../src/federation/discovery.ts";
import { PeerPairing } from "../../../src/federation/peer-pairing.ts";
import {
  RAISE_TEAM_REQUEST,
  resetTeamRequests,
} from "../../../src/federation/testing/team-requests.test-helpers.ts";
import { LocalIndex } from "../../../src/index/local-index.ts";
import { createIpcServer } from "../../../src/ipc/server/index.ts";
import { bindFederationPrompts } from "../../../src/platform/assemble/federation-boot.ts";
import { MockVault } from "../../../src/vault/mock.ts";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  resetTeamRequests();
});

async function startGateway(root: string) {
  const db = new Database(":memory:");
  cleanups.push(() => db.close());
  LocalIndex.ensureSchema(db);
  const localIndex = new LocalIndex(db);
  const listenPath =
    process.platform === "win32"
      ? String.raw`\\.\pipe\nimbus-team-listen-` + randomUUID()
      : join(root, "g.sock");
  const server = createIpcServer({
    listenPath,
    vault: new MockVault(),
    version: "0.0.0-test",
    localIndex,
    federationDiscovery: new InMemoryDiscoveryProvider([]),
    federationPairing: new PeerPairing(localIndex),
  });
  await server.start();
  let stopped: Promise<void> | undefined;
  const stop = () => {
    stopped ??= server.stop();
    return stopped;
  };
  cleanups.push(stop);
  bindFederationPrompts(server, {} as never);
  return { listenPath, stop };
}

const PROGRAM = join(import.meta.dir, "../../../../cli/test/fixtures/team-listen.ts");

/** The program in a process of its own: what it prints, and a keyboard. */
function startListening(root: string, socketPath: string) {
  const child = Bun.spawn([process.execPath, PROGRAM, socketPath], {
    env: { ...process.env, ...platformEnv(root), NO_COLOR: "1" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  cleanups.push(() => child.kill());
  const text = { out: "", err: "" };
  const read = async (name: "out" | "err", stream: ReadableStream<Uint8Array>): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) text[name] += decoder.decode(chunk, { stream: true });
  };
  const ended = Promise.all([read("out", child.stdout), read("err", child.stderr), child.exited]);
  return {
    text,
    ended,
    press: (key: string) => {
      child.stdin.write(key);
      child.stdin.flush();
    },
    /** Waits until the text is on the screen after that place, and answers the place behind it. */
    until: async (needle: string, from = 0): Promise<number> => {
      const deadline = Date.now() + 20_000;
      while (!text.out.includes(needle, from)) {
        if (Date.now() > deadline) {
          throw new Error(`"${needle}" did not come. Shown: ${text.out}\nErrors: ${text.err}`);
        }
        await Bun.sleep(10);
      }
      return text.out.indexOf(needle, from) + needle.length;
    },
  };
}

/** In the order in which they end, and so in the order in which they are asked. */
const QUESTIONS: ReadonlyArray<{
  method: string;
  lines: string[];
  key: string;
  verdict: string | undefined;
}> = [
  {
    method: "federation.consentRequest",
    lines: [
      'Colleague peer:asker asks to read the shared namespace "team-a".',
      'Their reason: "release review"',
    ],
    key: "y",
    verdict: "approved",
  },
  {
    method: "federation.quorumRequest",
    lines: [
      'Colleague peer:asker asks to run warehouse_query with the team credential "prod-warehouse".',
      'Their reason: "monthly numbers"',
      'Inputs: {"sql":"select 1"}',
      "One yes is enough, so yours decides.",
    ],
    key: "y",
    verdict: "approved",
  },
  {
    method: "federation.approvalRequest",
    lines: ["Colleague peer:asker asks you to decide for them: slack.message.post"],
    key: "y",
    verdict: "approved",
  },
  {
    method: "federation.scheduleRequest",
    lines: ["They learn only which 30-minute blocks are busy: no titles, attendees or places."],
    key: "\r", // Enter alone: No is preselected
    verdict: "denied",
  },
  {
    method: "federation.preflightRequest",
    lines: [
      'Colleague peer:asker asks for a preflight check of v1.4.2 in "payments".',
      "  bun test   (in /work/payments)",
      "It is given the ref and the name of 1 changed symbol: chargeCard",
    ],
    key: "\u001b", // Esc sends nothing
    verdict: undefined,
  },
];

test("all five questions are shown with their facts, and each key reaches the one who asked", async () => {
  expect(QUESTIONS.map((q) => q.method).sort()).toEqual(Object.keys(RAISE_TEAM_REQUEST).sort());
  const root = mkdtempSync(join(tmpdir(), "nimbus-team-listen-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const gateway = await startGateway(root);

  // Asked before the program starts, so it has to fetch them too.
  const verdicts: Array<string | undefined> = QUESTIONS.map(() => undefined);
  for (const [i, { method }] of QUESTIONS.entries()) {
    void RAISE_TEAM_REQUEST[method]?.(60_000 + i * 1_000).then((v) => {
      verdicts[i] = v;
    });
  }

  const person = startListening(root, gateway.listenPath);
  let from = 0;
  for (const { lines, key } of QUESTIONS) {
    // First its own lines: the question before is drawn once more when it is answered, "Allow it?" included.
    for (const line of lines) from = await person.until(`${line}\n`, from);
    await person.until("Allow it?", from);
    from = person.text.out.length;
    await Bun.sleep(key === "\u001b" ? 0 : 600); // a quicker key would count for the question before
    person.press(key);
  }
  await person.until("Left open until ", from);
  expect(verdicts).toEqual(QUESTIONS.map((q) => q.verdict));

  // Ended at the gateway while it is on the screen, as after an answer in another window.
  from = person.text.out.length;
  void RAISE_TEAM_REQUEST["federation.consentRequest"]?.(60_000);
  await person.until("Allow it?", from);
  federationConsent.clear();
  await person.until("This request is no longer waiting (", from);

  await gateway.stop();
  const [, , exitCode] = await person.ended;
  expect(person.text.err).toContain("The connection to the gateway is lost");
  expect(exitCode).toBe(1);
}, 60_000);

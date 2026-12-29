/**
 * The questions a colleague's request puts to this gateway's person, through the real start-up wiring
 * and over a real connection: each ends when the colleague hangs up, and early enough for the answer
 * to arrive while the colleague still waits.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { delegatedApprovalBroker } from "../../engine/delegated-approval-broker.ts";
import { DelegationStore } from "../../engine/delegation-store.ts";
import { quorumCoordinator } from "../../engine/quorum/quorum-singleton.ts";
import { BLOCK_MS, floorToBlock } from "../../federation/_lib/free-busy-blocks.ts";
import { federationConsent } from "../../federation/consent-broker.ts";
import { buildFederationLanServer } from "../../federation/federation-server.ts";
import { FreeBusyLimiter } from "../../federation/free-busy-limiter.ts";
import { NamespaceStore } from "../../federation/namespace-store.ts";
import { preflightConsent } from "../../federation/preflight-consent-broker.ts";
import { scheduleConsent } from "../../federation/schedule-consent-broker.ts";
import { CURRENT_SCHEMA_VERSION, LocalIndex } from "../../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../../index/migrations/runner.ts";
import { generateBoxKeypair } from "../../ipc/lan-crypto.ts";
import { generatePairingCode } from "../../ipc/lan-pairing.ts";
import type { ServerCtx } from "../../ipc/server/context.ts";
import { tryDispatchSchedulingRpc } from "../../ipc/server/dispatchers/scheduling-rpcs.ts";
import { TeamVaultStore } from "../../teamvault/team-vault-store.ts";
import type { ApprovalVerdict } from "../../util/owner-prompt-timeout.ts";
import type { QuestionEnd } from "../../util/question-end.ts";
import { type FederationWire, openFederationWire } from "./testing/federation-wire.test-helpers.ts";

const NS = "project:zurich";
/** A shared tool that two people must approve. */
const VOTED_TOOL = "github_pr_list";
const HOUR_MS = 3_600_000;

let w: FederationWire;
let peerId: string;
/** The ids of the questions that reached this gateway's person. */
let asked: string[];

const remember = (_method: string, params: unknown): void => {
  asked.push(String((params as { requestId: unknown }).requestId));
};

beforeEach(async () => {
  w = await openFederationWire();
  asked = [];
  preflightConsent.setBroadcast(remember);
  scheduleConsent.setBroadcast(remember);
  federationConsent.setBroadcast(remember);
  delegatedApprovalBroker.setBroadcast((requestId) => asked.push(requestId));
  quorumCoordinator.setBroadcast((requestId) => asked.push(requestId));
});
afterEach(async () => {
  scheduleConsent.setBroadcast(() => {});
  await w.close();
});

/** B serves A with a granted namespace, a command of its own for it, and a shared tool that needs votes. */
async function bootAndGrant(): Promise<void> {
  writeFileSync(
    join(w.root, "nimbus.toml"),
    [
      "[lan]",
      'bind = "127.0.0.1"',
      `[federation.preflight."${NS}"]`,
      'command = "bun"',
      'args = ["--version"]',
      "timeout_seconds = 1",
    ].join("\n"),
  );
  await w.bootB();
  peerId = await w.pairA();
  const ns = new NamespaceStore(w.db);
  ns.publish(NS, [{ kind: "service", value: "github" }]);
  ns.grant(NS, peerId, "viewer", true);
  const vault = new TeamVaultStore(w.db);
  vault.createEntry("prod", "github", "owner");
  vault.grant("prod", peerId, VOTED_TOOL);
  w.quorum.set(VOTED_TOOL, { approvers: 2, windowSeconds: 5 });
}

async function auditRow(actionType: string): Promise<Record<string, unknown> | undefined> {
  const start = Date.now();
  for (;;) {
    const row = w.db
      .query("SELECT hitl_status, federation_json FROM audit_log WHERE action_type = ?")
      .get(actionType) as Record<string, unknown> | null;
    if (row !== null) return row;
    if (Date.now() - start > 4000) return undefined;
    await Bun.sleep(10);
  }
}

const window = () => {
  const fromMs = floorToBlock(Date.now()) + 2 * BLOCK_MS;
  return { fromMs, toMs: fromMs + 4 * BLOCK_MS };
};

type Ask = readonly [
  name: string,
  method: string,
  params: () => Record<string, unknown>,
  answerLate: (id: string) => boolean,
  recordedAs: string,
];
const QUESTIONS: readonly Ask[] = [
  [
    "a preflight",
    "federation.preflight",
    () => ({ namespace: NS, ref: "HEAD", changedSurface: ["a.ts"], purpose: "merge" }),
    (id) => preflightConsent.respond(id, true),
    "federation.preflight.no_answer",
  ],
  [
    "a delegated decision",
    "federation.requestApproval",
    () => ({ actionType: "slack.message.post" }),
    (id) => delegatedApprovalBroker.respond(id, "self", true),
    "hitl.delegate.answered",
  ],
  [
    "a free/busy request",
    "federation.freeBusy",
    window,
    (id) => scheduleConsent.respondFrom(id, true, { kind: "cli", answerSource: "human" }),
    "federation.freebusy.no_answer",
  ],
  [
    "an erase request",
    "federation.purge",
    () => ({ externalId: "ext-1" }),
    (id) => federationConsent.respond(id, true),
    "federation.purge",
  ],
  [
    "a vote on a shared tool",
    "federation.invoke",
    () => ({ entry: "prod", toolId: VOTED_TOOL, purpose: "release", args: {} }),
    (id) => quorumCoordinator.respond(id, "peer:late", true),
    "teamvault.invoke.quorum_failed",
  ],
];

describe("the colleague hangs up while the person here is being asked", () => {
  test.each(QUESTIONS)("%s ends as unanswered, and a later yes does nothing", async (...ask) => {
    const [, method, params, answerLate, recordedAs] = ask;
    await bootAndGrant();
    await expect(w.call(method, params(), 60)).rejects.toThrow("timeout");
    expect(asked).toHaveLength(1);
    // Well before this gateway's own 5 seconds are over.
    expect(await auditRow(recordedAs)).toBeDefined();
    expect(answerLate(asked[0] ?? "")).toBe(false);
    expect(new NamespaceStore(w.db).getActiveGrant(NS, peerId)).toBeDefined(); // nothing erased
    const ran = w.auditTypes("").filter((t) => t.endsWith(".answered") && t !== recordedAs);
    expect(ran).toEqual([]); // and no command or tool ran
  });
});

describe("the colleague's gateway says how long it waits", () => {
  test("a delegated decision nobody takes ends in time for the answer to travel back", async () => {
    await bootAndGrant();
    const params = { actionType: "slack.message.post", waitMs: 5_060 }; // 60 ms and the way back
    const start = Date.now();
    expect(await w.call("federation.requestApproval", params)).toEqual({
      approved: false,
      outcome: "no_answer",
    });
    expect(Date.now() - start).toBeLessThan(3_000);
  });

  test("a preflight nobody approves in time runs nothing and says that nobody answered", async () => {
    await bootAndGrant();
    // The command may run for one second and the answer needs five to travel back.
    const params = { ...QUESTIONS[0]?.[2](), waitMs: 6_060 };
    const start = Date.now();
    expect(await w.call("federation.preflight", params)).toEqual({
      kind: "error",
      error: "no_answer",
    });
    expect(Date.now() - start).toBeLessThan(3_000);
  });
});

describe("this gateway asks a colleague's gateway", () => {
  /** A third gateway that would ask its own person for an hour; it notes how long it really asks. */
  async function colleague(answers: ApprovalVerdict[]): Promise<{ id: string; windows: number[] }> {
    const cDb = new Database(":memory:");
    runIndexedSchemaMigrations(cDb, CURRENT_SCHEMA_VERSION);
    const windows: number[] = [];
    const answer = async (_asked: unknown, end: QuestionEnd): Promise<ApprovalVerdict> => {
      windows.push(end.ms);
      return answers.shift() ?? "no_answer";
    };
    const c = buildFederationLanServer({
      db: cDb,
      index: new LocalIndex(cDb),
      identity: generateBoxKeypair(),
      lan: {
        bind: "127.0.0.1",
        port: 0,
        pairingWindowSeconds: 60,
        maxFailedAttempts: 3,
        lockoutSeconds: 60,
      },
      consentTimeoutMs: HOUR_MS,
      notify: () => {},
      delegateApproval: answer,
      freeBusy: {
        db: cDb,
        limiter: new FreeBusyLimiter(),
        requestApproval: answer,
        approvalWindowMs: HOUR_MS,
      },
    });
    await c.lanServer.start();
    w.stops.push(() => void c.lanServer.stop());
    const code = generatePairingCode();
    c.pairingWindow.open(code);
    const port = c.lanServer.listenAddr()?.port ?? 0;
    const id = await w.ipcOpts.federationPairing?.initiatePair("127.0.0.1", port, code);
    return { id: String(id), windows };
  }

  test("a delegate has this gateway's own consent timeout, and only a real no is one", async () => {
    const delegation = await w.bootB();
    const { id, windows } = await colleague(["denied", "no_answer"]);
    new DelegationStore(w.db).create({
      delegatePeer: id,
      scopeKind: "action_type",
      scopeValue: "email.send",
      expiresAt: Date.now() + 60_000,
    });

    const no = { kind: "answered", peerId: id, approved: false } as const;
    expect(await delegation?.requestRemote("email.send")).toEqual(no);
    expect(await delegation?.requestRemote("email.send")).toEqual({ kind: "timeout" });
    expect(windows).toEqual([5_000, 5_000]);
  });

  test("a free/busy request has the consent timeout and ten seconds more", async () => {
    await w.bootB();
    const { id, windows } = await colleague(["denied"]);
    w.db.run("INSERT INTO sync_state (connector_id, last_sync_at) VALUES ('outlook', ?)", [
      Date.now(),
    ]);
    const ctx = { options: { ...w.ipcOpts, localIndex: w.localIndex }, getClientKind: () => "cli" };
    const ask = { peerId: id, ...window(), durationMin: 30 };
    expect(
      await tryDispatchSchedulingRpc(ctx as unknown as ServerCtx, "scheduling.ask", ask, "c1"),
    ).toEqual({ kind: "error", error: "declined" });
    expect(windows).toEqual([15_000]); // the call itself waits 5 seconds longer, for the way back
  });
});

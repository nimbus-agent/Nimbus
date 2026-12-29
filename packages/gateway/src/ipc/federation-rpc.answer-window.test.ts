import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { delegatedApprovalBroker } from "../engine/delegated-approval-broker.ts";
import { quorumCoordinator } from "../engine/quorum/quorum-singleton.ts";
import { federationConsent } from "../federation/consent-broker.ts";
import { TeamVaultStore } from "../teamvault/team-vault-store.ts";
import type { ApprovalVerdict } from "../util/owner-prompt-timeout.ts";
import type { QuestionEnd } from "../util/question-end.ts";
import { dispatchFederationRpc, type FederationRpcContext } from "./federation-rpc.ts";
import {
  asColleague,
  OWNER,
  setupFederationRpcTests,
} from "./testing/federation-rpc.test-helpers.ts";

/**
 * What a colleague's request means for the person at THIS gateway: how long they are asked, that the
 * question ends when the colleague hangs up, and that nobody answering is never written down as a no.
 */
const fixture = setupFederationRpcTests();
afterEach(() => {
  quorumCoordinator.setBroadcast(() => {});
  delegatedApprovalBroker.setBroadcast(() => {});
});

/** Calls `method` as a colleague who stays connected, unless `over` names another caller. */
async function call(
  method: string,
  params: Record<string, unknown>,
  over: Partial<FederationRpcContext> = {},
): Promise<unknown> {
  const out = await dispatchFederationRpc(method, params, {
    ...asColleague(fixture.ctx()),
    ...over,
  });
  expect(out.kind).toBe("hit");
  return (out as { value: unknown }).value;
}

/** A colleague whose connection ends with `gone`. */
const colleague = (gone: AbortSignal): Pick<FederationRpcContext, "caller"> => ({
  caller: { via: "lan", gone },
});

function decisions(db: Database, actionType: string): unknown[] {
  const rows = db
    .query("SELECT federation_json AS j FROM audit_log WHERE action_type = ? ORDER BY id")
    .all(actionType) as Array<{ j: string }>;
  return rows.map((r) => (JSON.parse(r.j) as { decision: unknown }).decision);
}

describe("federation.requestApproval - a delegate's answer", () => {
  const ask = (verdict: ApprovalVerdict | undefined): Promise<unknown> =>
    call(
      "federation.requestApproval",
      { peerId: "peer:owner", actionType: "jira.issue.create" },
      verdict === undefined ? {} : { delegateApproval: () => Promise.resolve(verdict) },
    );

  test("says whether somebody answered, so that silence is not a no for the owner", async () => {
    expect(await ask("approved")).toEqual({ approved: true, outcome: "answered" });
    expect(await ask("denied")).toEqual({ approved: false, outcome: "answered" });
    expect(await ask("no_answer")).toEqual({ approved: false, outcome: "no_answer" });
    expect(await ask(undefined)).toEqual({ approved: false, outcome: "no_answer" });
    expect(decisions(fixture.db, "hitl.delegate.answered")).toEqual([
      "approved",
      "rejected",
      "no_answer",
      "no_answer",
    ]);
  });

  test("the delegate has the own window, or less when the owner's gateway waits less", async () => {
    const ends: QuestionEnd[] = [];
    const gone = new AbortController().signal;
    const over: Partial<FederationRpcContext> = {
      consentTimeoutMs: 30_000,
      ...colleague(gone),
      delegateApproval: (_req, end) => {
        ends.push(end);
        return Promise.resolve("no_answer");
      },
    };
    const params = { peerId: "peer:owner", actionType: "jira.issue.create" };
    await call("federation.requestApproval", params, over);
    await call("federation.requestApproval", { ...params, waitMs: 25_000 }, over);
    expect(ends).toEqual([
      { ms: 30_000, gone },
      { ms: 20_000, gone },
    ]);
  });
});

describe("federation.invoke - the votes for a team credential", () => {
  function vault(): { over: Partial<FederationRpcContext>; runs: () => number } {
    const store = new TeamVaultStore(fixture.db);
    store.createEntry("prod-aws", "aws", "owner", 1);
    store.grant("prod-aws", "peer:abc", "aws.ec2.instance.stop", 1);
    let runs = 0;
    return {
      runs: () => runs,
      over: {
        teamVault: {
          quorumFor: () => ({ approvers: 1, windowSeconds: 60 }),
          runTool: () => {
            runs++;
            return Promise.resolve({ stopped: true });
          },
          isConnectorAllowed: () => true,
        },
      },
    };
  }
  const params = {
    peerId: "peer:abc",
    entry: "prod-aws",
    toolId: "aws.ec2.instance.stop",
    purpose: "x",
  };
  const FAILED = { kind: "error", error: "quorum_failed" };

  test("end as failed at once when the colleague hangs up; a later vote runs nothing", async () => {
    const { over, runs } = vault();
    const gone = new AbortController();
    const asked = Promise.withResolvers<string>();
    quorumCoordinator.setBroadcast((requestId) => asked.resolve(requestId));
    const answer = call("federation.invoke", params, { ...over, ...colleague(gone.signal) });
    const requestId = await asked.promise;
    gone.abort();
    expect(await answer).toEqual(FAILED);
    expect(quorumCoordinator.respond(requestId, "peer:late", true)).toBe(false);
    expect(runs()).toBe(0);
  });

  test("end early enough for the tool to run and its result to travel back", async () => {
    const { over, runs } = vault();
    const asked: string[] = [];
    quorumCoordinator.setBroadcast((requestId) => asked.push(requestId));
    const started = Date.now();
    // The rule allows a minute; the colleague waits 65 seconds and a bit, which the tool may need.
    expect(await call("federation.invoke", { ...params, waitMs: 65_050 }, over)).toEqual(FAILED);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(asked).toHaveLength(1);
    // With no time left for a vote nobody is asked.
    expect(await call("federation.invoke", { ...params, waitMs: 30_000 }, over)).toEqual(FAILED);
    expect(asked).toHaveLength(1);
    expect(runs()).toBe(0);
  });
});

describe("federation.preflight", () => {
  test("hands the owner's question the asker's wait and the signal that the asker is gone", async () => {
    const ends: QuestionEnd[] = [];
    const gone = new AbortController().signal;
    const over: Partial<FederationRpcContext> = {
      ...colleague(gone),
      preflight: {
        isPeerGranted: () => true,
        resolveCommand: () => ({ command: "bun", args: [], cwd: "/x", timeoutSeconds: 60 }),
        requestApproval: (_input, end) => {
          ends.push(end);
          return Promise.resolve("no_answer");
        },
        approvalWindowMs: 600_000,
        runCommand: () => Promise.reject(new Error("must not run")),
        audit: () => {},
      },
    };
    const params = { peerId: "peer:a", namespace: "n", ref: "HEAD", purpose: "x" };
    expect(await call("federation.preflight", { ...params, waitMs: 100_000 }, over)).toEqual({
      kind: "error",
      error: "no_answer",
    });
    expect(ends).toEqual([{ ms: 35_000, gone }]);
  });
});

describe("federation.purge - silence and a gone asker erase nothing", () => {
  const params = { peerId: "peer:home", externalId: "user-42" };
  const DENIED = { kind: "error", error: "purge_denied" };

  test("nobody answers: refused as before, and recorded as no answer", async () => {
    federationConsent.setBroadcast(() => {});
    expect(await call("federation.purge", params, { consentTimeoutMs: 20 })).toEqual(DENIED);
    expect(decisions(fixture.db, "federation.purge")).toEqual(["no_answer"]);
  });

  test("the asker hangs up: the question ends at once", async () => {
    const gone = new AbortController();
    const asked = Promise.withResolvers<string>();
    federationConsent.setBroadcast((_m, p) =>
      asked.resolve((p as { requestId: string }).requestId),
    );
    const over = { consentTimeoutMs: 60_000, ...colleague(gone.signal) };
    const answer = call("federation.purge", params, over);
    const requestId = await asked.promise;
    gone.abort();
    expect(await answer).toEqual(DENIED);
    expect(federationConsent.respond(requestId, true)).toBe(false);
  });

  test("the owner's no stays a no in the record", async () => {
    federationConsent.setBroadcast((_m, p) => {
      queueMicrotask(() =>
        federationConsent.respond((p as { requestId: string }).requestId, false),
      );
    });
    expect(await call("federation.purge", params)).toEqual(DENIED);
    expect(decisions(fixture.db, "federation.purge")).toEqual(["denied"]);
  });
});

describe("federation.query - its answer is remembered, so the question stays open", () => {
  const params = { peerId: "peer:bob", namespace: "ns", purpose: "x" };
  const own = (method: string, p: Record<string, unknown>) => call(method, p, { caller: OWNER });
  const withdraw = () =>
    own("federation.namespace.revoke", { namespace: "ns", peerId: "peer:bob" });
  async function share(): Promise<void> {
    const filters = [{ kind: "type", value: "pull_request" }];
    await own("federation.namespace.publish", { name: "ns", filters });
    await own("federation.namespace.grant", {
      namespace: "ns",
      peerId: "peer:bob",
      role: "viewer",
    });
  }

  test("a yes after the colleague hung up answers their next query without another question", async () => {
    await share();
    const sent: string[] = [];
    federationConsent.setBroadcast((_m, p) => sent.push((p as { requestId: string }).requestId));
    const gone = new AbortController();
    const over = { consentTimeoutMs: 60_000, ...colleague(gone.signal) };
    const first = call("federation.query", params, over);
    await Bun.sleep(1);
    gone.abort();
    expect(federationConsent.respond(sent[0] as string, true)).toBe(true);
    expect(await first).toEqual({ kind: "ok", response: { items: [] } });
    expect(await call("federation.query", params)).toEqual({ kind: "ok", response: { items: [] } });
    expect(sent).toHaveLength(1);
    await withdraw();
  });

  test("nobody answers: a timeout, not remembered as a no, and a late yes finds nothing", async () => {
    await share();
    const sent: string[] = [];
    federationConsent.setBroadcast((_m, p) => sent.push((p as { requestId: string }).requestId));
    const timedOut = { kind: "error", error: "timeout_waiting_for_consent" };
    expect(await call("federation.query", params, { consentTimeoutMs: 20 })).toEqual(timedOut);
    expect(federationConsent.respond(sent[0] as string, true)).toBe(false);
    expect(await call("federation.query", params, { consentTimeoutMs: 20 })).toEqual(timedOut);
    expect(sent).toHaveLength(2);
    await withdraw();
  });
});

/**
 * Phase 12 acceptance criterion: closing a FireHydrant incident through Nimbus needs a person's yes, given after its
 * state was shown, and a no is recorded as `hitl_status = 'rejected'` with nothing sent. The IPC method and the executor
 * are the real ones, over a real audit log; only the connector and the person are fakes.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { NO_POLICY_OVERLAY } from "../engine/executor.ts";
import { buildSecurityTriageExecutor } from "../engine/run-ask.ts";
import type { AnswerSource, PlannedAction } from "../engine/types.ts";
import { LocalIndex } from "../index/local-index.ts";
import { type ConsentCoordinator, humanOnlyConsent, observeAsks } from "../ipc/consent.ts";
import { securityRespond } from "../ipc/security-respond-rpc.ts";

const CLOSE = "firehydrant.incident.close";
const BEFORE = "firehydrant.before.read";

let db: Database;
let localIndex: LocalIndex;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  localIndex = new LocalIndex(db);
});
afterEach(() => {
  db.close();
});

async function close(approved: boolean, answerSource: AnswerSource = "human") {
  const log: string[] = [];
  const sent: PlannedAction[] = [];
  const prompts: string[] = [];
  const answer = async (_client: string, p: { prompt: string }) => {
    log.push("asked");
    prompts.push(p.prompt);
    return { approved, answerSource };
  };
  const person: ConsentCoordinator = {
    requestConsent: answer,
    requestConfirmedConsent: async (client, p) => ({
      ...(await answer(client, p)),
      typed: p.confirmText,
    }),
    rejectAllPending(): void {},
    pendingCount: () => 0,
  };
  const reply = await securityRespond(
    { change: "close", target: "firehydrant:inc-1" },
    {
      ready: () => true,
      makeExecutor: ({ clientId, onNonHuman, onAsk }) =>
        buildSecurityTriageExecutor({
          clientId,
          consentCoordinator: observeAsks(humanOnlyConsent(person, onNonHuman), onAsk),
          localIndex,
          dispatcher: {
            dispatch: async (action) => {
              log.push(action.type);
              sent.push(action);
              return action.type === BEFORE ? INCIDENT : { ok: true, confirmed: true };
            },
          },
          egressSink: { append: () => undefined },
          policyHitl: NO_POLICY_OVERLAY,
          previewCredentialFor: () => "team",
          getTribalKbConfig: () => undefined,
        }),
    },
    { kind: "cli", clientId: "cli-1" },
  );
  const audited = db
    .query<{ hitl_status: string }, [string]>(
      "SELECT hitl_status FROM audit_log WHERE action_type = ?",
    )
    .all(CLOSE)
    .map((r) => r.hitl_status);
  return { reply, log, sent, prompts, audited };
}
const INCIDENT = { id: "inc-1", number: 42, name: "Checkout down", current_milestone: "mitigated" };

test("a no is recorded as rejected and nothing is sent, after the state was shown", async () => {
  const { reply, log, prompts, audited } = await close(false);
  expect(reply.outcome).toBe("rejected");
  expect(log).toEqual([BEFORE, "asked"]);
  expect(prompts[0]).toContain("Close FireHydrant incident inc-1");
  expect(prompts[0]).toContain("mitigated");
  expect(audited).toEqual(["rejected"]);
});

test("a yes that no person gave is a no", async () => {
  const { reply, log, audited } = await close(true, "script");
  expect(reply.outcome).toBe("rejected");
  expect(log).toEqual([BEFORE, "asked"]);
  expect(audited).toEqual(["rejected"]);
});

test("a person's yes sends the one change", async () => {
  const { reply, log, sent, audited } = await close(true);
  expect(reply).toEqual({ outcome: "executed", target: "inc-1", actionType: CLOSE });
  expect(log).toEqual([BEFORE, "asked", CLOSE]);
  expect(sent[1]?.payload).toEqual({
    mcpToolId: "firehydrant_firehydrant_incident_close",
    input: { incidentId: "inc-1" },
  });
  expect(audited).toEqual(["approved"]);
});

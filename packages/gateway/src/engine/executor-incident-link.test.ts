// Phase 10 IC4: the incident link on an action (spec § 5.4, I20, I29, static D46(e)). The link is a join
// key the executor records first in the audit row and in the egress summary; a linked action is the local
// owner's own (never delegated, never standing-approved, never an outside origin), and the gate records the
// exact prompt the owner was shown, for a LINKED action only (OR-IC4-2).
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  baseScenario,
  ruleCounters,
} from "../connectors/connector-writes/standing-scenarios.test-helpers.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import type { RemoteApprovalOutcome } from "./delegated-approval.ts";
import { DelegationStore } from "./delegation-store.ts";
import type { ExecutorDelegationDep } from "./executor.ts";
import { IncidentLinkError } from "./incident-link.ts";
import {
  harness,
  LINK,
  linked,
  PLAIN,
  PREFIX,
  rowOf,
} from "./testing/executor-incident-link.test-helpers.ts";
import type { PlannedAction } from "./types.ts";

describe("2.4 a linked action is the owner's own (refused before any row)", () => {
  const outside: [string, Partial<PlannedAction>][] = [
    ["origin model", { origin: "model" }],
    ["origin agent", { origin: "agent" }],
    [
      "a proposer",
      {
        proposer: {
          door: "agent",
          captureId: "cap_0123456789abcdef0123456789abcdef",
          label: null,
          labelSource: "declared",
          summary: "s",
          createdAt: 0,
          expiresAt: 1,
        },
      },
    ],
    [
      "a workflow provenance",
      {
        provenance: {
          kind: "owner_workflow",
          workflowId: "w",
          workflowSha256: "0".repeat(64),
          stepIndex: 0,
          runId: "r",
          trigger: "owner_cli",
          fieldSources: {},
        },
      },
    ],
  ];
  for (const [name, extra] of outside) {
    test(`a linked action carrying ${name} throws before any audit row, egress row or dispatch`, async () => {
      const h = harness();
      await expect(h.exec.execute({ ...linked(PLAIN), ...extra })).rejects.toThrow(
        IncidentLinkError,
      );
      await expect(h.exec.gate({ ...linked(PLAIN), ...extra })).rejects.toThrow(IncidentLinkError);
      expect(h.audits).toHaveLength(0);
      expect(h.egress).toHaveLength(0);
      expect(h.dispatched).toHaveLength(0);
      expect(h.prompts).toHaveLength(0);
    });
  }

  test("a malformed link throws before any row", async () => {
    const h = harness();
    for (const bad of [
      { id: "nope", version: 1 },
      { id: LINK.id, version: 0 },
      { id: LINK.id, version: 1, extra: 1 },
    ]) {
      await expect(
        h.exec.execute({
          ...PLAIN,
          incident: bad as unknown as NonNullable<PlannedAction["incident"]>,
        }),
      ).rejects.toThrow(IncidentLinkError);
    }
    expect(h.audits).toHaveLength(0);
    expect(h.egress).toHaveLength(0);
    expect(h.dispatched).toHaveLength(0);
  });
});

describe("2.5 a linked action is never delegated (I20)", () => {
  function delegated(): { dep: ExecutorDelegationDep; asked: { n: number } } {
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, 35);
    const store = new DelegationStore(db);
    store.create({
      delegatePeer: "peer:bob",
      scopeKind: "action_type",
      scopeValue: "email.send",
      expiresAt: 9e15,
      nowMs: 1,
    });
    const asked = { n: 0 };
    const dep: ExecutorDelegationDep = {
      store,
      isOperatorValid: () => true,
      requestRemote: async (): Promise<RemoteApprovalOutcome> => {
        asked.n += 1;
        return { kind: "answered", peerId: "peer:bob", approved: true };
      },
    };
    return { dep, asked };
  }

  test("control: an UNLINKED action with the same delegate is delegated", async () => {
    const d = delegated();
    const h = harness({ delegation: d.dep });
    await h.exec.execute(PLAIN);
    expect(d.asked.n).toBe(1);
    expect(h.prompts).toHaveLength(0);
  });

  test("a linked action with a delegate that would approve still prompts the local owner; the delegate is never asked", async () => {
    const d = delegated();
    const h = harness({ delegation: d.dep });
    const r = await h.exec.execute(linked(PLAIN));
    expect(r.status).toBe("ok");
    expect(d.asked.n).toBe(0);
    expect(h.prompts).toHaveLength(1);
  });
});

describe("2.6 a linked action never matches a standing rule (I55)", () => {
  test("a live standing-rule dependency set is consulted but never reaches a rule, a refusal or a claim", async () => {
    const calls = { policy: 0, refusal: 0 };
    const h = harness({
      standing: {
        // A bare in-memory database: a rule lookup (step 6) or a claim (step 9) would throw on the missing tables.
        standingRules: {
          db: new Database(":memory:"),
          policyAllows: () => {
            calls.policy += 1;
            return true;
          },
          refusal: () => {
            calls.refusal += 1;
            return undefined;
          },
        },
        userMcpWriteGrants: () => [],
      },
    });
    const r = await h.exec.execute(linked(PLAIN));
    expect(r.status).toBe("ok");
    expect(calls.policy).toBe(1);
    expect(calls.refusal).toBe(0);
    expect(h.prompts).toHaveLength(1);
    expect(h.audits.at(-1)?.hitlStatus).toBe("approved");
    expect(rowOf(h)).not.toContain("standingRule");
  });
});

describe("2.6b a linked action that ALSO matches a live standing rule is refused, never standing-approved (I55)", () => {
  test("control: the same action without the link IS standing-approved; with the link nothing is recorded and nothing is claimed", async () => {
    const control = baseScenario();
    const hc = harness({ standing: { standingRules: control.deps, userMcpWriteGrants: () => [] } });
    const ok = await hc.exec.execute(control.action);
    expect(ok.status).toBe("ok");
    expect(hc.audits.at(-1)?.hitlStatus).toBe("standing_approved");
    expect(hc.prompts).toHaveLength(0);

    const s = baseScenario();
    const h = harness({ standing: { standingRules: s.deps, userMcpWriteGrants: () => [] } });
    await expect(h.exec.execute({ ...s.action, incident: LINK })).rejects.toThrow(
      IncidentLinkError,
    );
    expect(h.audits).toHaveLength(0);
    expect(h.egress).toHaveLength(0);
    expect(h.dispatched).toHaveLength(0);
    expect(ruleCounters(s)).toEqual({ used: 0, fires: 0 });
  });
});

describe("2.7 the link is the action's own top-level field only", () => {
  test("a payload-nested `incident` key is no link and changes nothing about the gate", async () => {
    const h = harness();
    await h.exec.execute({ type: "email.send", payload: { to: "a@b.c", incident: LINK } });
    expect(rowOf(h).startsWith('{"incident"')).toBe(false);
    expect(h.egress[0]?.payloadSummary.startsWith('{"incident"')).toBe(false);
    // the payload's own key stays inside `action` for the unlinked action
    expect(rowOf(h)).toContain('"payload":{"to":"a@b.c","incident":{"id"');
  });
});

describe("4.4 an `incident` inside a tool's input is the tool's own argument, never the link", () => {
  test("it reaches the connector unchanged and the row has no link", async () => {
    const h = harness();
    const action: PlannedAction = {
      type: "search.run",
      payload: { mcpToolId: "search_run", input: { incident: LINK, q: "x" } },
    };
    await h.exec.execute(action);
    expect(h.dispatched[0]?.payload).toEqual(action.payload);
    expect(h.dispatched[0]?.incident).toBeUndefined();
    expect(rowOf(h).startsWith('{"incident"')).toBe(false);
    expect(h.egress[0]?.payloadSummary.startsWith(PREFIX)).toBe(false);
  });
});

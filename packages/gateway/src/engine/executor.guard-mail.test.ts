/**
 * The customer-data guard on mail (Phase 12 Wave 5, slice 4): a send or draft that holds customer data needs the
 * owner's typed text, names the records it came from, and is never answered by a delegate or a standing rule.
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { dbRun } from "../db/write.ts";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { type GuardContext, setGuardContext } from "../guard/guard-context.ts";
import { rebuildGuardFingerprints } from "../guard/guard-rebuild.ts";
import { bindGuardMailDb, GUARD_MAIL_CONFIRM_TEXT } from "../guard/mail-escalation.ts";
import { LocalIndex } from "../index/local-index.ts";
import {
  CONFIRM_MISMATCH_REASON,
  CONFIRM_UNSUPPORTED_REASON,
  type ExecutorDelegationDep,
  NO_POLICY_OVERLAY,
  ToolExecutor,
  type ToolExecutorExtras,
  UNATTENDED_NO_RULE_REASON,
} from "./executor.ts";
import type { ConfirmedApprovalRequest, ConsentChannel, PlannedAction } from "./types.ts";

const EMAIL = "jane@cust.com";
const CTX: GuardContext = {
  salt: new Uint8Array(32).fill(5),
  own: { domains: new Set(["acme.io"]), addresses: new Set() },
};

let db: Database;

beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  dbRun(
    db,
    "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES ('zendesk:1', 'zendesk', 'ticket', '1', 'Refund for a lost parcel', 'refund please', ?, 1, 1)",
    [JSON.stringify({ requester_email: EMAIL })],
  );
  await rebuildGuardFingerprints(db, CTX, { liveContext: () => CTX });
  setGuardContext(CTX);
  bindGuardMailDb(db);
});

afterEach(() => {
  setGuardContext(undefined);
  bindGuardMailDb(undefined);
  db.close();
});

const send = (body: string, over: Partial<PlannedAction> = {}): PlannedAction => ({
  type: "gmail.message.send",
  payload: {
    mcpToolId: "gmail_message_send",
    input: { to: "sam@acme.io", subject: "Weekly notes", body },
  },
  ...over,
});

function harness(
  opts: {
    typed?: string;
    canType?: boolean;
    delegation?: ExecutorDelegationDep;
    extras?: ToolExecutorExtras;
  } = {},
) {
  const plain: string[] = [];
  const confirmed: ConfirmedApprovalRequest[] = [];
  const audits: string[] = [];
  const dispatched: PlannedAction[] = [];
  const consent: ConsentChannel = {
    requestApproval: async (prompt) => {
      plain.push(prompt);
      return { approved: true, answerSource: "human" };
    },
    ...(opts.canType === false
      ? {}
      : {
          requestConfirmedApproval: async (req: ConfirmedApprovalRequest) => {
            confirmed.push(req);
            return {
              approved: true,
              typed: opts.typed ?? GUARD_MAIL_CONFIRM_TEXT,
              answerSource: "human" as const,
            };
          },
        }),
  };
  const exec = new ToolExecutor(
    consent,
    { recordAudit: (e) => audits.push(e.actionJson) },
    {
      dispatch: async (a) => {
        dispatched.push(a);
        return { ok: true };
      },
    },
    opts.delegation,
    NULL_EGRESS_SINK,
    NO_POLICY_OVERLAY,
    undefined,
    opts.extras,
  );
  return { exec, plain, confirmed, audits, dispatched };
}

describe("a mail that holds customer data", () => {
  test("is sent once the owner types the text; the prompt names the record, never the value it matched", async () => {
    const h = harness();
    // An ordinary send whose text names the customer: the body is the owner's to see, the guard's lines are not.
    expect((await h.exec.execute(send(`please write to ${EMAIL}`))).status).toBe("ok");
    expect(h.plain).toEqual([]);
    const req = h.confirmed[0];
    expect(req?.confirmText).toBe(GUARD_MAIL_CONFIRM_TEXT);
    const lines = [
      "Customer data: a recipient is not in these records, which this message holds data from",
      "- zendesk Refund for a lost parcel",
    ];
    expect(req?.prompt).toContain(lines.join("\n"));
    expect(req?.details?.["customerData"]).toEqual(lines);
    expect(lines.join("\n")).not.toContain(EMAIL);
    expect(h.dispatched).toHaveLength(1);
    expect(JSON.parse(h.audits[0] ?? "{}")).toMatchObject({ guard_matches: 1, confirm: "matched" });
  });

  test("an approval without the exact text sends nothing", async () => {
    const h = harness({ typed: "yes" });
    expect(await h.exec.execute(send(EMAIL))).toEqual({
      status: "rejected",
      reason: CONFIRM_MISMATCH_REASON,
    });
    expect(h.dispatched).toEqual([]);
  });

  test("a channel that cannot take typed text sends nothing", async () => {
    const h = harness({ canType: false });
    expect(await h.exec.execute(send(EMAIL))).toEqual({
      status: "rejected",
      reason: CONFIRM_UNSUPPORTED_REASON,
    });
    expect(h.plain).toEqual([]);
    expect(h.dispatched).toEqual([]);
  });

  test("the count stays in the audit row when a long body is cut", async () => {
    const h = harness();
    await h.exec.execute(send(`${EMAIL} ${"word ".repeat(4000)}`));
    expect(h.audits[0]).toContain('"guard_matches":1');
  });

  test("a delegate is not asked, even one that could type the text; the same mail without it is delegated", async () => {
    let asked = 0;
    const delegation: ExecutorDelegationDep = {
      store: { activeDelegateePeer: () => "peer", activeDelegateFor: () => true },
      isOperatorValid: () => true,
      requestRemote: async () => {
        asked++;
        return { kind: "answered", approved: true, peerId: "peer" };
      },
      requestRemoteConfirmed: async (_type, typed) => {
        asked++;
        return { kind: "answered", approved: true, peerId: "peer", typed };
      },
    };
    const h = harness({ delegation });
    await h.exec.execute(send(EMAIL));
    expect(asked).toBe(0);
    expect(h.confirmed).toHaveLength(1);
    await h.exec.execute(send("nothing special"));
    expect(asked).toBe(1);
  });

  test("standing rules are not consulted; the same mail without customer data does consult them", async () => {
    let consulted = 0;
    const standingRules = {
      get db(): Database {
        return db;
      },
      policyAllows: () => {
        consulted++;
        return false;
      },
    } as unknown as NonNullable<ToolExecutorExtras["standingRules"]>;
    // Whatever the check reads first, reading any dependency counts as consulting it.
    const spied = new Proxy(standingRules, {
      get(t, k, r) {
        consulted++;
        return Reflect.get(t, k, r) as unknown;
      },
    });
    const draft = (body: string): PlannedAction => ({
      type: "gmail.draft.create",
      payload: {
        mcpToolId: "gmail_draft_create",
        input: { to: "sam@acme.io", subject: "s", body },
      },
    });
    const h = harness({ extras: { standingRules: spied, unattended: true } });
    expect(await h.exec.execute(draft(EMAIL))).toEqual({
      status: "rejected",
      reason: UNATTENDED_NO_RULE_REASON,
    });
    expect(consulted).toBe(0);
    await h.exec.execute(draft("nothing special")).catch(() => undefined);
    expect(consulted).toBeGreaterThan(0);
  });
});

describe("other actions", () => {
  test("a reply that quotes the customer's own record is an ordinary approval", async () => {
    const h = harness();
    const reply: PlannedAction = {
      type: "gmail.message.send",
      payload: {
        mcpToolId: "gmail_message_send",
        input: { to: EMAIL, subject: "Re", body: EMAIL },
      },
    };
    expect((await h.exec.execute(reply)).status).toBe("ok");
    expect(h.plain).toHaveLength(1);
    expect(h.confirmed).toEqual([]);
  });

  test("a mail without customer data keeps its ordinary prompt and audit row", async () => {
    const h = harness();
    expect((await h.exec.execute(send("nothing special"))).status).toBe("ok");
    expect(h.confirmed).toEqual([]);
    expect(h.plain).toHaveLength(1);
    expect(h.plain[0]).not.toContain("Customer data");
    expect(h.audits[0]).not.toContain("guard_matches");
  });

  test("an action that is not a mail is not checked", async () => {
    const h = harness();
    await h.exec.execute({ type: "slack.message.post", payload: { channel: "C1", text: EMAIL } });
    expect(h.confirmed).toEqual([]);
    expect(h.plain).toHaveLength(1);
  });
});

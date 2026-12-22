import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { AnswerSource } from "../engine/types.ts";
import { LocalIndex } from "../index/local-index.ts";
import {
  CONSENT_TIMED_OUT_MESSAGE,
  type ConsentCoordinator,
  ConsentDisconnectedError,
} from "../ipc/consent.ts";
import type { ServerCtx } from "../ipc/server/context.ts";
import { NO_ANSWER_REASON } from "../util/owner-prompt-timeout.ts";
import { runGuardApproval } from "./guard-actions.ts";
import { GUARD_CONFIRM_TEXT, guardConfirmPlan } from "./guard-confirm.ts";

type Answer =
  | { approved: boolean; typed: string; answerSource: AnswerSource }
  | ConsentDisconnectedError;

interface Asked {
  clientId: string;
  confirmText: string;
  actionType: string | undefined;
  prompt: string;
}

/** A coordinator that answers every typed request with `answer` and records what it was asked. */
function coordinator(answer: Answer): { impl: ConsentCoordinator; asked: Asked[]; plain: number } {
  const state = { asked: [] as Asked[], plain: 0 };
  const impl: ConsentCoordinator = {
    requestConsent: async () => {
      state.plain += 1;
      return { approved: true, answerSource: "human" };
    },
    requestConfirmedConsent: async (clientId, p) => {
      state.asked.push({
        clientId,
        confirmText: p.confirmText,
        actionType: p.actionType,
        prompt: p.prompt,
      });
      if (answer instanceof ConsentDisconnectedError) throw answer;
      return answer;
    },
    rejectAllPending: () => {},
    pendingCount: () => 0,
  };
  return {
    impl,
    asked: state.asked,
    get plain() {
      return state.plain;
    },
  };
}

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => db.close());

function ctxOf(impl: ConsentCoordinator, withIndex = true): ServerCtx {
  return {
    consentImpl: impl,
    options: withIndex ? { localIndex: new LocalIndex(db) } : {},
  } as unknown as ServerCtx;
}

function auditRows(): { action_type: string; hitl_status: string; action_json: string }[] {
  return db
    .query("SELECT action_type, hitl_status, action_json FROM audit_log ORDER BY id")
    .all() as { action_type: string; hitl_status: string; action_json: string }[];
}

const REVEAL = { type: "guard.reveal" as const, payload: { itemId: "zendesk:1", forMs: 60_000 } };

describe("guard-confirm", () => {
  test("guard.reveal and guard.allow are confirmed by typing their exact text; no other type has a guard plan", () => {
    expect(GUARD_CONFIRM_TEXT).toEqual({
      "guard.reveal": "reveal to agents",
      "guard.allow": "allow this commit",
    });
    expect(guardConfirmPlan("guard.reveal")).toEqual({ kind: "text", text: "reveal to agents" });
    expect(guardConfirmPlan("guard.allow")).toEqual({ kind: "text", text: "allow this commit" });
    for (const t of ["guard.allow.used", "guard.status", "egress.prune", "toString", "__proto__"]) {
      expect(guardConfirmPlan(t)).toBeUndefined();
    }
  });
});

describe("runGuardApproval", () => {
  test("a person typing the exact text approves, on the calling connection, and the gate audits it", async () => {
    const c = coordinator({ approved: true, typed: "reveal to agents", answerSource: "human" });
    expect(await runGuardApproval(ctxOf(c.impl), "client-7", REVEAL)).toBe("approved");
    expect(c.asked).toHaveLength(1);
    expect(c.asked[0]).toMatchObject({
      clientId: "client-7",
      confirmText: "reveal to agents",
      actionType: "guard.reveal",
    });
    expect(c.asked[0]?.prompt).toContain("zendesk:1");
    expect(c.plain).toBe(0);
    const rows = auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action_type: "guard.reveal", hitl_status: "approved" });
    expect(rows[0]?.action_json).toContain("zendesk:1");
  });

  test("an approval that did not come from a person is `not_a_person` and audited as rejected", async () => {
    for (const answerSource of ["auto", "script", "unknown", "delegate", "remote"] as const) {
      const c = coordinator({ approved: true, typed: "reveal to agents", answerSource });
      expect(await runGuardApproval(ctxOf(c.impl), "c", REVEAL)).toBe("not_a_person");
    }
    expect(auditRows().every((r) => r.hitl_status === "rejected")).toBe(true);
  });

  test("a mistyped confirmation, or a No, is `declined`", async () => {
    for (const typed of ["reveal", "Reveal to agents", "reveal to agents ", ""]) {
      const c = coordinator({ approved: true, typed, answerSource: "human" });
      expect(await runGuardApproval(ctxOf(c.impl), "c", REVEAL)).toBe("declined");
    }
    const no = coordinator({ approved: false, typed: "", answerSource: "human" });
    expect(await runGuardApproval(ctxOf(no.impl), "c", REVEAL)).toBe("declined");
    expect(auditRows().every((r) => r.hitl_status === "rejected")).toBe(true);
  });

  test("a prompt nobody answered is `no_answer`", async () => {
    const c = coordinator(
      new ConsentDisconnectedError(CONSENT_TIMED_OUT_MESSAGE, NO_ANSWER_REASON),
    );
    expect(await runGuardApproval(ctxOf(c.impl), "c", REVEAL)).toBe("no_answer");
  });

  test("a gateway with no local index asks nobody and declines", async () => {
    const c = coordinator({ approved: true, typed: "reveal to agents", answerSource: "human" });
    expect(await runGuardApproval(ctxOf(c.impl, false), "c", REVEAL)).toBe("declined");
    expect(c.asked).toHaveLength(0);
  });
});

// The four security incident writes (`@nimbus-dev/connectors` 0.36.0, Phase 12 Wave 3): their rows against the
// installed connectors, what the owner is shown and must type, and a rejection through the real gate.
import { describe, expect, test } from "bun:test";
import { createBeforeStateRunner } from "../../engine/before-state.ts";
import { HITL_REQUIRED, NO_POLICY_OVERLAY, ToolExecutor } from "../../engine/executor.ts";
import { serviceOf } from "../../engine/service-of.ts";
import type { PlannedAction } from "../../engine/types.ts";
import { mcpClientToolKey } from "../lazy-mesh/tool-map.ts";
import { isAgentNeverOffered } from "./agent-door.ts";
import { renderConfirmText } from "./confirm.ts";
import { CONNECTOR_WRITE_ROWS } from "./index.ts";
import { installedRegistration } from "./installed-schema-keys.test-helpers.ts";
import { isModelOfferableRow, MODEL_NEVER_OFFERED_REASONS } from "./model-offerable.ts";
import { reversibilityClassOf } from "./reversibility.ts";
import { SECURITY_REVERSIBILITY } from "./security-reversibility.ts";

const USER = "00u118oQYT4TBGuay0g4";
const SAM = { userId: USER, login: "sam+admin@example.test" };
const OKTA_REPLY = {
  id: USER,
  login: SAM.login,
  status: "ACTIVE",
  lastLogin: "2026-12-20T08:00:00.000Z",
};
const INCIDENT_REPLY = {
  id: "inc-1",
  name: "Checkout is down",
  severity: "SEV1",
  current_milestone: "mitigated",
  services: ["checkout", "payments"],
  tickets: [
    { summary: "Rotate the key", state: "in_progress" },
    { summary: "Page the owner", state: "done" },
    { state: "open" },
  ],
};

const SECURITY_RESPONSE_ROWS = CONNECTOR_WRITE_ROWS.filter((r) =>
  /^(?:okta|firehydrant)\./.test(r.actionType),
);
const rowOf = (toolId: string) => {
  const row = SECURITY_RESPONSE_ROWS.find((r) => r.toolId === toolId);
  if (row === undefined) throw new Error(`no row ${toolId}`);
  return row;
};
const actionOf = (toolId: string, input: Record<string, unknown>): PlannedAction => {
  const type = rowOf(toolId).actionType;
  return { type, payload: { mcpToolId: mcpClientToolKey(serviceOf(type), toolId), input } };
};

/** The owner's own door over the real gate: `reply` is what a read gives. */
async function run(
  action: PlannedAction,
  answer: { approved: boolean; typed?: string },
  reply: unknown,
) {
  const prompts: string[] = [];
  const typed: string[] = [];
  const audits: { hitlStatus: string; actionJson: string }[] = [];
  const dispatched: PlannedAction[] = [];
  const exec = new ToolExecutor(
    {
      requestApproval: async (prompt, details) => {
        prompts.push(`${prompt} ${JSON.stringify(details)}`);
        return { approved: answer.approved, answerSource: "human" };
      },
      requestConfirmedApproval: async (req) => {
        prompts.push(JSON.stringify(req));
        typed.push(req.confirmText);
        return { approved: answer.approved, typed: answer.typed ?? "", answerSource: "human" };
      },
    },
    { recordAudit: (e) => audits.push({ hitlStatus: e.hitlStatus, actionJson: e.actionJson }) },
    {
      dispatch: async (a) => {
        dispatched.push(a);
        if (a.type !== action.type && reply instanceof Error) throw reply;
        return a.type === action.type ? { ok: true } : reply;
      },
    },
    undefined,
    { append: () => {} },
    NO_POLICY_OVERLAY,
    undefined,
    {
      beforeState: createBeforeStateRunner({ readsEveryOrigin: true }),
      userMcpWriteGrants: () => [],
    },
  );
  const result = await exec.execute(action);
  return {
    result,
    prompt: prompts.join("\n"),
    typed,
    audit: audits.at(-1),
    wrote: dispatched.filter((a) => a.type === action.type).length,
  };
}

describe("the rows", () => {
  test("HITL types named by the connectors, Okta Wave 4 and FireHydrant Wave 3, each with a read", () => {
    expect(SECURITY_RESPONSE_ROWS.map((r) => [r.actionType, r.wave, r.before?.tool])).toEqual([
      ["okta.user.suspend", 4, "okta_user_get"],
      ["okta.user.unsuspend", 4, "okta_user_get"],
      ["firehydrant.incident.resolve", 3, "firehydrant_incident_get"],
      ["firehydrant.incident.close", 3, "firehydrant_incident_get"],
    ]);
    for (const r of SECURITY_RESPONSE_ROWS) {
      expect(HITL_REQUIRED.has(r.actionType)).toBe(true);
      expect(installedRegistration(r.toolId, serviceOf(r.actionType))).toContain(
        `mutates: "${r.actionType}"`,
      );
    }
  });

  test("no model and no outside agent is ever offered one", () => {
    for (const r of SECURITY_RESPONSE_ROWS) {
      expect(isModelOfferableRow(r)).toBe(false);
      expect(isAgentNeverOffered(r.toolId)).toBe(true);
      expect(MODEL_NEVER_OFFERED_REASONS[r.toolId]).toContain("the owner's own act");
    }
  });

  test("a read needs an id", () => {
    for (const r of SECURITY_RESPONSE_ROWS) expect(r.before?.args({})).toBeUndefined();
  });

  test("only a suspension can be undone, and only of someone who was active", () => {
    const suspend = SECURITY_REVERSIBILITY["okta_user_suspend"];
    if (suspend?.decl.class !== "reversible") throw new Error("not reversible");
    expect(suspend.decl.inverse).toBe("okta_user_unsuspend");
    expect(suspend.captures?.pick(OKTA_REPLY, {}, undefined)).toEqual({ status: "ACTIVE" });
    expect(suspend.decl.invert(SAM, { status: "ACTIVE" })).toEqual(SAM);
    expect(suspend.decl.invert(SAM, { status: "SUSPENDED" })).toBeUndefined();
    for (const r of SECURITY_RESPONSE_ROWS.slice(1)) {
      expect(reversibilityClassOf(r)).toBe("irreversible");
    }
  });
});

describe("what the owner types", () => {
  test("the login, with the + and ' that logins have", () => {
    const text = (login: unknown) =>
      renderConfirmText(rowOf("okta_user_suspend"), { userId: USER, login });
    expect(text(SAM.login)).toEqual({ ok: true, text: "okta/suspend sam+admin@example.test" });
    expect(text("o'connor@example.test")).toMatchObject({ ok: true });
    for (const login of [undefined, "", " sam@x.test", "sam@x.test\n", "s\u0430m@x.test"]) {
      expect(text(login).ok).toBe(false);
    }
  });
});

describe("through the gate", () => {
  test("a rejected suspension runs nothing and is audited so, after showing the account", async () => {
    const out = await run(actionOf("okta_user_suspend", SAM), { approved: false }, OKTA_REPLY);
    expect(out.result.status).toBe("rejected");
    expect(out.wrote).toBe(0);
    expect(out.audit?.hitlStatus).toBe("rejected");
    expect(out.typed).toEqual(["okta/suspend sam+admin@example.test"]);
    expect(out.prompt).toContain("Status now");
    expect(out.prompt).toContain("ACTIVE");
    expect(out.prompt).toContain("2026-12-20T08:00:00.000Z");
  });

  test("an approval without the exact login typed is none", async () => {
    const action = actionOf("okta_user_suspend", SAM);
    const wrong = await run(action, { approved: true, typed: "okta/suspend sam" }, OKTA_REPLY);
    expect([wrong.result.status, wrong.wrote]).toEqual(["rejected", 0]);
    const typed = "okta/suspend sam+admin@example.test";
    const right = await run(action, { approved: true, typed }, OKTA_REPLY);
    expect([right.result.status, right.wrote, right.audit?.hitlStatus]).toEqual([
      "ok",
      1,
      "approved",
    ]);
  });

  test("an account whose status cannot be read is not suspended", async () => {
    const typed = "okta/suspend sam+admin@example.test";
    for (const reply of [new Error("503"), { login: SAM.login }]) {
      const out = await run(actionOf("okta_user_suspend", SAM), { approved: true, typed }, reply);
      expect([out.result.status, out.wrote, out.typed]).toEqual(["rejected", 0, []]);
    }
  });

  test.each(["firehydrant_incident_resolve", "firehydrant_incident_close"])(
    "%s shows the incident and its open tickets, and a rejection runs nothing",
    async (toolId) => {
      const action = actionOf(toolId, { incidentId: "inc-1" });
      const no = await run(action, { approved: false }, INCIDENT_REPLY);
      expect([no.result.status, no.wrote, no.audit?.hitlStatus]).toEqual([
        "rejected",
        0,
        "rejected",
      ]);
      for (const text of ["Checkout is down", "SEV1", "mitigated", "checkout, payments"]) {
        expect(no.prompt).toContain(text);
      }
      expect(no.prompt).toContain("2: Rotate the key; (untitled)");
      expect((await run(action, { approved: true }, INCIDENT_REPLY)).wrote).toBe(1);
    },
  );

  test("an incident with every ticket done says none are open", () => {
    const select = rowOf("firehydrant_incident_close").before?.select;
    const tickets = [{ state: "done" }, { state: "cancelled" }];
    const shown = (reply: object) =>
      Object.fromEntries((select?.(reply, {}, undefined) ?? []).map((f) => [f.label, f.value]));
    expect(shown({ ...INCIDENT_REPLY, tickets })["Tickets still open"]).toBe("none");
    const cut = shown({ ...INCIDENT_REPLY, tickets, ticketsNotShown: 3 });
    expect(cut["Tickets still open"]).toBe("0 (and 3 tickets that were not read)");
    expect(shown({ name: "x" })).toEqual({ Incident: "x" });
  });
});

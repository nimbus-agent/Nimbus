// Phase 12 slice 5 (T9): `security.triage`, the owner's entry point to the four triage writes. Every
// refusal happens before any executor is made (so before any vendor request); an accepted call builds the
// exact action the row names and runs it through the executor the platform hands out.
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { freshDb, NOW, snyk } from "../agents/_lib/__fixtures__/security-seed.ts";
import type { ToolExecutor } from "../engine/executor.ts";
import type { ActionResult, PlannedAction } from "../engine/types.ts";
import { upsertIndexedItem } from "../index/item-store.ts";
import {
  dispatchSecurityTriageRpc,
  requireSecurityOwnerKind,
  type SecurityTriageReply,
  type SecurityTriageRpcCtx,
  SecurityTriageRpcError,
} from "./security-triage-rpc.ts";
import type { ClientKind } from "./server/client-kind.ts";

let db: Database;
beforeEach(() => {
  db = freshDb();
  seed("semgrep", "finding", "abc", {
    severity: "high",
    status: "open",
    repository_url: "https://github.com/acme/pay",
    file_path: "src/db.ts",
    rule_name: "sqli",
    line: 4,
    finding_id: 42,
    issue_type: "sast",
  });
  seed("semgrep", "finding", "old", { severity: "high", status: "open", finding_id: null });
  seed("sonarqube", "code_issue", "AX-1", { type: "VULNERABILITY", severity: "MAJOR" });
  seed("sonarqube", "code_issue", "AX-BUG", { type: "BUG", severity: "MAJOR" });
  seed("sonarqube", "security_hotspot", "HS-1", { key: "HS-1", status: "TO_REVIEW" });
  seed("gitguardian", "secret_incident", "77", { status: "TRIGGERED" });
  snyk(db, { id: "S1" });
});
afterEach(() => {
  db.close();
});

function seed(
  service: string,
  type: string,
  externalId: string,
  metadata: Record<string, unknown>,
) {
  upsertIndexedItem(db, {
    service,
    type,
    externalId,
    title: `${service} ${externalId}`,
    modifiedAt: NOW,
    syncedAt: NOW,
    metadata,
  });
}

type Harness = {
  readonly ctx: SecurityTriageRpcCtx;
  readonly actions: PlannedAction[];
  readonly made: { clientId: string }[];
};

function harness(
  over: {
    result?: (a: PlannedAction, onNonHuman: () => void) => ActionResult | Promise<ActionResult>;
    ready?: boolean;
    sonarBase?: string | null;
    /** False: the fake executor ends without putting a prompt to the owner (a guard refused). */
    asks?: boolean;
  } = {},
): Harness {
  const actions: PlannedAction[] = [];
  const made: { clientId: string }[] = [];
  const ctx: SecurityTriageRpcCtx = {
    db,
    ready: () => over.ready ?? true,
    projectRepos: () => ({}),
    sonarqubeBase: async () => over.sonarBase ?? null,
    makeExecutor: ({ clientId, onNonHuman, onAsk }) => {
      made.push({ clientId });
      const exec: Pick<ToolExecutor, "execute"> = {
        execute: async (a) => {
          actions.push(a);
          if (over.asks !== false) onAsk();
          return over.result === undefined
            ? { status: "ok", result: { ok: true } }
            : over.result(a, onNonHuman);
        },
      };
      return exec;
    },
  };
  return { ctx, actions, made };
}

const OWNER = { kind: "cli" as ClientKind, clientId: "c1" };

async function triage(h: Harness, params: unknown, caller = OWNER): Promise<SecurityTriageReply> {
  const out = await dispatchSecurityTriageRpc("security.triage", params, h.ctx, caller);
  if (out.kind !== "hit") throw new Error("miss");
  return out.value;
}

async function rpcError(p: Promise<unknown>): Promise<SecurityTriageRpcError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SecurityTriageRpcError) return e;
    throw e;
  }
  throw new Error("expected a SecurityTriageRpcError");
}

describe("who may call it", () => {
  const refused: ClientKind[] = ["editor", "unknown", "mcp", "http", "chatops", "fleet", "push"];
  test("every kind but cli and ui is refused before anything is read or made (I63)", async () => {
    for (const kind of refused) {
      const h = harness();
      const e = await rpcError(
        triage(h, { finding: "semgrep:abc", verb: "review" }, { kind, clientId: "c1" }),
      );
      expect(e.rpcCode, kind).toBe(-32000);
      expect(e.message, kind).toStartWith("ERR_SECURITY_FORBIDDEN_CLIENT: ");
      expect(h.made, kind).toEqual([]);
    }
    for (const kind of ["cli", "ui"] as const) {
      const h = harness();
      const out = await triage(
        h,
        { finding: "semgrep:abc", verb: "review" },
        { kind, clientId: "c" },
      );
      expect(out.outcome, kind).toBe("executed");
    }
    expect(() => requireSecurityOwnerKind("editor")).toThrow(SecurityTriageRpcError);
    expect(() => requireSecurityOwnerKind("ui")).not.toThrow();
  });

  test("no connection to ask on, or no executor bound (a demo gateway): refused, nothing made", async () => {
    const h = harness();
    const none = await rpcError(
      triage(h, { finding: "semgrep:abc", verb: "review" }, { kind: "cli", clientId: "" }),
    );
    expect(none.rpcCode).toBe(-32602);
    const unbound = harness({ ready: false });
    const e = await rpcError(triage(unbound, { finding: "semgrep:abc", verb: "review" }));
    expect(e.message).toStartWith("ERR_SECURITY_TRIAGE_UNAVAILABLE: ");
    expect(unbound.made).toEqual([]);
    expect(h.made).toEqual([]);
  });

  test("another method is a miss", async () => {
    const h = harness();
    expect(await dispatchSecurityTriageRpc("security.scan", {}, h.ctx, OWNER)).toEqual({
      kind: "miss",
    });
  });
});

describe("params", () => {
  test("malformed params are -32602 before anything is read", async () => {
    const bad: unknown[] = [
      null,
      [],
      "semgrep:abc",
      {},
      { finding: "", verb: "review" },
      { finding: "semgrep:abc" },
      { finding: "semgrep:abc", verb: "ignore" },
      { finding: "semgrep:abc", verb: "review", extra: 1 },
      { finding: "semgrep:abc", verb: "review", reason: 3 },
      { finding: "semgrep:abc", verb: "review", resolution: "SAFE" },
      { finding: "semgrep:abc", verb: "review", revoked: "yes" },
      { finding: "semgrep:abc", verb: "review", note: 1 },
      { finding: "x".repeat(1025), verb: "review" },
    ];
    for (const p of bad) {
      const h = harness();
      const e = await rpcError(triage(h, p));
      expect(e.rpcCode, JSON.stringify(p)).toBe(-32602);
      expect(h.made).toEqual([]);
    }
  });
});

describe("the action built for each target", () => {
  test("Semgrep: the row's action type, the mesh tool key and the exact input", async () => {
    const h = harness();
    const out = await triage(h, {
      finding: "semgrep:abc",
      verb: "suppress",
      reason: "false_positive",
      note: "not reachable",
    });
    expect(out).toEqual({
      outcome: "executed",
      finding: "semgrep:abc",
      actionType: "semgrep.finding.triage",
    });
    expect(h.actions).toEqual([
      {
        type: "semgrep.finding.triage",
        payload: {
          mcpToolId: "semgrep_semgrep_finding_triage",
          input: {
            findingId: 42,
            issue_type: "sast",
            state: "ignored",
            reason: "false_positive",
            note: "not reachable",
          },
        },
      },
    ]);
    expect(h.made).toEqual([{ clientId: "c1" }]);
  });

  test("SonarQube issue, hotspot and GitGuardian", async () => {
    const cases: [Record<string, unknown>, string, string, Record<string, unknown>][] = [
      [
        { finding: "sonarqube:AX-1", verb: "suppress", reason: "accepted" },
        "sonarqube.issue.transition",
        "sonarqube_sonarqube_issue_transition",
        { issueKey: "AX-1", transition: "accept" },
      ],
      [
        { finding: "item:sonarqube:HS-1", verb: "review", resolution: "fixed", note: "patched" },
        "sonarqube.hotspot.change_status",
        "sonarqube_sonarqube_hotspot_review",
        { hotspotKey: "HS-1", status: "REVIEWED", resolution: "FIXED", comment: "patched" },
      ],
      [
        { finding: "gitguardian:77", verb: "resolve", revoked: true },
        "gitguardian.incident.set_status",
        "gitguardian_gitguardian_incident_set_status",
        { id: 77, status: "RESOLVED", secret_revoked: true },
      ],
    ];
    for (const [params, type, key, input] of cases) {
      const h = harness();
      const out = await triage(h, params);
      expect(out.outcome, type).toBe("executed");
      expect(out.actionType, type).toBe(type);
      expect(h.actions, type).toEqual([{ type, payload: { mcpToolId: key, input } }]);
    }
  });

  test("a group key with one triageable member resolves to it", async () => {
    const h = harness();
    const out = await triage(h, { finding: "github:acme/pay|src/db.ts|sqli|4", verb: "reopen" });
    expect(out).toMatchObject({ outcome: "executed", finding: "semgrep:abc" });
    expect(h.actions[0]?.payload?.["input"]).toEqual({
      findingId: 42,
      issue_type: "sast",
      state: "reopened",
    });
  });
});

describe("refused before any executor is made", () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["unknown id", { finding: "semgrep:nope", verb: "review" }, "no finding or finding group"],
    ["a Snyk vuln", { finding: "snyk:S1", verb: "suppress" }, "not a finding Nimbus can triage"],
    ["a SonarQube BUG", { finding: "sonarqube:AX-BUG", verb: "reopen" }, "VULNERABILITY"],
    ["no finding id", { finding: "semgrep:old", verb: "review" }, "re-sync this Semgrep"],
    ["issue review", { finding: "sonarqube:AX-1", verb: "review" }, "no review transition"],
    ["gitguardian review", { finding: "gitguardian:77", verb: "review" }, "no review state"],
    ["empty note", { finding: "semgrep:abc", verb: "review", note: "" }, "the note is empty"],
    [
      "over-limit note",
      { finding: "sonarqube:AX-1", verb: "reopen", note: "x".repeat(1001) },
      "at most 1000",
    ],
    [
      "acknowledged on the Cloud default base",
      { finding: "sonarqube:HS-1", verb: "review", resolution: "acknowledged" },
      "resolution ACKNOWLEDGED is not available on SonarQube Cloud (sonarcloud.io, sonarqube.us, sonarqube.au)",
    ],
  ];
  for (const [name, params, reason] of cases) {
    test(name, async () => {
      const h = harness();
      const out = await triage(h, params);
      expect(out.outcome).toBe("refused");
      expect(out.reason).toContain(reason);
      expect(h.made).toEqual([]);
      expect(h.actions).toEqual([]);
    });
  }

  test("an unknown id names no action type; a known target names its own", async () => {
    const h = harness();
    expect((await triage(h, { finding: "semgrep:nope", verb: "review" })).actionType).toBeNull();
    expect((await triage(h, { finding: "sonarqube:AX-1", verb: "review" })).actionType).toBe(
      "sonarqube.issue.transition",
    );
  });

  test("ACKNOWLEDGED on a SonarQube Server base is sent", async () => {
    const h = harness({ sonarBase: "https://sonar.acme.internal" });
    const out = await triage(h, {
      finding: "sonarqube:HS-1",
      verb: "review",
      resolution: "acknowledged",
    });
    expect(out.outcome).toBe("executed");
    expect(h.actions[0]?.payload?.["input"]).toMatchObject({ resolution: "ACKNOWLEDGED" });
  });
});

describe("the outcome", () => {
  test("a rejection is reported with its reason", async () => {
    const h = harness({ result: () => ({ status: "rejected", reason: "declined by the owner" }) });
    expect(await triage(h, { finding: "semgrep:abc", verb: "review" })).toEqual({
      outcome: "rejected",
      finding: "semgrep:abc",
      actionType: "semgrep.finding.triage",
      reason: "declined by the owner",
    });
  });

  test("a rejection with no prompt put to the owner (a before-state guard) is refused, with the guard's reason", async () => {
    const guard = "sonarqube: the issue is already FIXED; its triage could not be undone";
    const h = harness({ asks: false, result: () => ({ status: "rejected", reason: guard }) });
    expect(await triage(h, { finding: "sonarqube:AX-1", verb: "reopen" })).toEqual({
      outcome: "refused",
      finding: "sonarqube:AX-1",
      actionType: "sonarqube.issue.transition",
      reason: guard,
    });
  });

  test("an approval that did not come from a person says so", async () => {
    const h = harness({
      result: (_a, onNonHuman) => {
        onNonHuman();
        return { status: "rejected", reason: "declined" };
      },
    });
    const out = await triage(h, { finding: "semgrep:abc", verb: "review" });
    expect(out.outcome).toBe("rejected");
    expect(out.reason).toContain("only a person");
  });

  test("GitGuardian's failed note surfaces as partial: the status changed, the note did not", async () => {
    const reply = { ok: true, incident: { id: 77, status: "IGNORED" }, note: "failed: 403" };
    const h = harness({
      result: () => ({
        status: "ok",
        result: { content: [{ type: "text", text: JSON.stringify(reply) }] },
      }),
    });
    const out = await triage(h, {
      finding: "gitguardian:77",
      verb: "suppress",
      reason: "low_risk",
      note: "rotated",
    });
    expect(out).toEqual({
      outcome: "executed",
      finding: "gitguardian:77",
      actionType: "gitguardian.incident.set_status",
      partial: "failed: 403",
    });
    const added = harness({
      result: () => ({ status: "ok", result: { ...reply, note: "added" } }),
    });
    expect(
      (await triage(added, { finding: "gitguardian:77", verb: "reopen", note: "x" })).partial,
    ).toBeUndefined();
  });

  test("a vendor error or a thrown dispatch is ERR_SECURITY_TRIAGE_FAILED", async () => {
    const isError = harness({
      result: () => ({
        status: "ok",
        result: { isError: true, content: [{ type: "text", text: "SonarQube 403: no" }] },
      }),
    });
    const e = await rpcError(triage(isError, { finding: "sonarqube:AX-1", verb: "reopen" }));
    expect(e.rpcCode).toBe(-32000);
    expect(e.message).toStartWith("ERR_SECURITY_TRIAGE_FAILED: ");
    expect(e.message).toContain("SonarQube 403");
    const thrown = harness({
      result: () => {
        throw new Error("Semgrep 500");
      },
    });
    const t = await rpcError(triage(thrown, { finding: "semgrep:abc", verb: "review" }));
    expect(t.message).toBe("ERR_SECURITY_TRIAGE_FAILED: Semgrep 500");
  });

  test("the error text drops bidi and format characters and turns control characters into spaces", async () => {
    const hostile = "Semgrep\u202E 500\u200B\nnext\u2028line";
    const h = harness({
      result: () => {
        throw new Error(hostile);
      },
    });
    const e = await rpcError(triage(h, { finding: "semgrep:abc", verb: "review" }));
    expect(e.message).toBe("ERR_SECURITY_TRIAGE_FAILED: Semgrep 500 nextline");
  });
});

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type {
  BeforeCaptures,
  BeforeStateReader,
  ConnectorWriteRow,
} from "../connectors/connector-writes/types.ts";
import type { EgressEntry } from "../egress/egress-record.ts";
import { LocalIndex } from "../index/local-index.ts";
import { type LocalBaseline, PolicyGate } from "../policy/policy-gate.ts";
import { signPolicy } from "../policy/policy-signing.ts";
import { PolicyStore } from "../policy/policy-store.ts";
import { isHitlRequiredByPolicy } from "../policy/quorum-override.ts";
import { encodeBase64 } from "../util/base64.ts";
import { generateEd25519Keypair } from "../util/ed25519.ts";
import {
  BEFORE_READ_HITL_REFUSAL,
  type BeforeStateRunnerOptions,
  createBeforeStateRunner,
  isBeforeReadActionType,
} from "./before-state.ts";
import { type ExecutorPolicyDep, NO_POLICY_OVERLAY, ToolExecutor } from "./executor.ts";
import {
  manualTimers,
  opsReturning,
  READER,
  REPLY_MARK,
  rowWith,
  WRITE,
} from "./testing/before-state.test-helpers.ts";
import type { AuditSink, ConnectorDispatcher, ConsentChannel, PlannedAction } from "./types.ts";

// ---- through the real executor -------------------------------------------------------------

interface Seen {
  prompts: string[];
  details: Array<Record<string, unknown> | undefined>;
  dispatched: PlannedAction[];
  audits: Array<{ actionType: string; hitlStatus: string; actionJson: string }>;
  egress: EgressEntry[];
}

function executorHarness(opts: {
  rows?: readonly ConnectorWriteRow[];
  withRunner?: boolean;
  policy?: ExecutorPolicyDep;
  readReply?: unknown;
  runner?: BeforeStateRunnerOptions;
}) {
  const seen: Seen = { prompts: [], details: [], dispatched: [], audits: [], egress: [] };
  const consent: ConsentChannel = {
    requestApproval: async (prompt, details) => {
      seen.prompts.push(prompt);
      seen.details.push(details);
      return { approved: true, answerSource: "human" as const };
    },
  };
  const audit: AuditSink = {
    recordAudit: (r) => {
      seen.audits.push({
        actionType: r.actionType,
        hitlStatus: r.hitlStatus,
        actionJson: r.actionJson,
      });
    },
  };
  const connectors: ConnectorDispatcher = {
    dispatch: async (a) => {
      seen.dispatched.push(a);
      return isBeforeReadActionType(a.type)
        ? (opts.readReply ?? { summary: `old ${REPLY_MARK}` })
        : { updated: true };
    },
  };
  const exec = new ToolExecutor(
    consent,
    audit,
    connectors,
    undefined,
    { append: (e) => void seen.egress.push(e) },
    opts.policy ?? NO_POLICY_OVERLAY,
    undefined,
    {
      beforeState:
        opts.withRunner === false
          ? undefined
          : createBeforeStateRunner({ rows: opts.rows ?? [rowWith(READER)], ...opts.runner }),
    },
  );
  return { exec, seen };
}

describe("before-state through the door's ToolExecutor", () => {
  test("the read is gated, audited and ledgered before the prompt, and the preview carries it", async () => {
    const { exec, seen } = executorHarness({});
    const out = await exec.execute(WRITE);
    expect(out).toEqual({ status: "ok", result: { updated: true } });
    expect(seen.dispatched.map((a) => a.type)).toEqual(["jira.before.read", "jira.issue.update"]);
    expect(seen.audits.map((a) => [a.actionType, a.hitlStatus])).toEqual([
      ["jira.before.read", "not_required"],
      ["jira.issue.update", "approved"],
    ]);
    expect(seen.egress.map((e) => [e.destination, e.resultStatus])).toEqual([
      ["jira", "authorized"],
      ["jira", "authorized"],
    ]);
    expect(seen.prompts).toHaveLength(1);
    expect(seen.details[0]?.["before"]).toEqual({
      status: "ok",
      fields: [{ label: "Summary", value: `old ${REPLY_MARK}` }],
    });
  });

  test("the read's reply never reaches the result handed back, the write's audit row or any egress row", async () => {
    const { exec, seen } = executorHarness({});
    const out = await exec.execute(WRITE);
    expect(JSON.stringify(out)).not.toContain(REPLY_MARK);
    for (const a of seen.audits) expect(a.actionJson).not.toContain(REPLY_MARK);
    for (const e of seen.egress) expect(JSON.stringify(e)).not.toContain(REPLY_MARK);
    // The control: the reply DID reach the owner's prompt details.
    expect(JSON.stringify(seen.details[0])).toContain(REPLY_MARK);
  });

  test("without a runner (every other executor): no read, and the prompt has no before", async () => {
    const { exec, seen } = executorHarness({ withRunner: false });
    await exec.execute(WRITE);
    expect(seen.dispatched.map((a) => a.type)).toEqual(["jira.issue.update"]);
    expect(seen.audits).toHaveLength(1);
    expect(seen.details[0]?.["before"]).toBeUndefined();
  });

  test("a HITL action that is not a connector-write row: no preview, no read, the plain prompt", async () => {
    const { exec, seen } = executorHarness({});
    await exec.execute({ type: "egress.prune", payload: {} });
    expect(seen.dispatched.map((a) => a.type)).toEqual(["egress.prune"]);
    expect(seen.prompts).toHaveLength(1);
    expect(seen.details[0]?.["before"]).toBeUndefined();
  });

  test("the door's unlisted-reader option: failed, no read runs", async () => {
    const { exec, seen } = executorHarness({});
    await exec.execute(WRITE, { beforeReaderUnlisted: true });
    expect(seen.dispatched.map((a) => a.type)).toEqual(["jira.issue.update"]);
    expect(seen.details[0]?.["before"]).toEqual({ status: "unavailable", reason: "failed" });
  });

  test("a read that times out shows timeout and the prompt still proceeds", async () => {
    const t = manualTimers();
    const seen: Seen = { prompts: [], details: [], dispatched: [], audits: [], egress: [] };
    const exec = new ToolExecutor(
      {
        requestApproval: async (prompt, details) => {
          seen.prompts.push(prompt);
          seen.details.push(details);
          return { approved: true, answerSource: "human" as const };
        },
      },
      { recordAudit: () => {} },
      {
        dispatch: (a) => {
          seen.dispatched.push(a);
          return isBeforeReadActionType(a.type) ? new Promise(() => {}) : Promise.resolve("done");
        },
      },
      undefined,
      { append: () => {} },
      NO_POLICY_OVERLAY,
      undefined,
      { beforeState: createBeforeStateRunner({ rows: [rowWith(READER)], timers: t.timers }) },
    );
    const pending = exec.execute(WRITE);
    await Bun.sleep(0);
    t.fire();
    expect(await pending).toEqual({ status: "ok", result: "done" });
    expect(seen.details[0]?.["before"]).toEqual({ status: "unavailable", reason: "timeout" });
  });
});

describe("a before-state read never raises a prompt (structural refusal in gate())", () => {
  const baseline: LocalBaseline = {
    retentionDays: 7,
    hitlRequired: new Set<string>(),
    quorum: new Map(),
    capabilitiesDisabled: new Set(),
  };

  /** A REAL signed org policy whose `[policy.hitl] require` names the read's type. */
  function signedPolicyRequiring(types: readonly string[]): {
    policy: ExecutorPolicyDep;
    db: Database;
  } {
    const kp = generateEd25519Keypair();
    const toml = `[policy]\nversion=1\norg="acme"\n[policy.hitl]\nrequire=${JSON.stringify(types)}\n`;
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const store = new PolicyStore(db);
    store.pinAnchorPubkey(encodeBase64(kp.pubkey), "manual", 1);
    store.persist({
      toml,
      sig: signPolicy(toml, encodeBase64(kp.privkey)),
      org: "acme",
      version: 1,
      source: "peer",
      fetchedAt: 1,
    });
    const gate = new PolicyGate(store, baseline);
    expect(gate.status().signatureValid).toBe(true);
    return {
      policy: { isHitlRequiredByPolicy: (t) => isHitlRequiredByPolicy(gate.enforced(), t) },
      db,
    };
  }

  test("a policy requiring HITL for jira.before.read: one prompt (the write's), no read dispatched", async () => {
    const { policy, db } = signedPolicyRequiring(["jira.before.read"]);
    const { exec, seen } = executorHarness({ policy });
    const out = await exec.execute(WRITE);
    expect(out.status).toBe("ok");
    expect(seen.prompts).toHaveLength(1);
    expect(seen.prompts[0]).toContain("jira.issue.update");
    expect(seen.dispatched.map((a) => a.type)).toEqual(["jira.issue.update"]);
    const readAudit = seen.audits.find((a) => a.actionType === "jira.before.read");
    expect(readAudit?.hitlStatus).toBe("rejected");
    expect(readAudit?.actionJson).toContain(BEFORE_READ_HITL_REFUSAL);
    expect(seen.egress.map((e) => [e.destination, e.resultStatus])).toEqual([
      ["jira", "blocked"],
      ["jira", "authorized"],
    ]);
    expect(seen.details[0]?.["before"]).toEqual({
      status: "unavailable",
      reason: "policy requires approval",
    });
    db.close();
  });

  test("control: the same signed policy naming nothing lets the read run", async () => {
    const { policy, db } = signedPolicyRequiring([]);
    const { exec, seen } = executorHarness({ policy });
    await exec.execute(WRITE);
    expect(seen.dispatched.map((a) => a.type)).toEqual(["jira.before.read", "jira.issue.update"]);
    db.close();
  });

  test("a before-read type on any executor is refused, not prompted, when it would need HITL", async () => {
    const { policy, db } = signedPolicyRequiring(["jira.before.read"]);
    const { exec, seen } = executorHarness({ policy, withRunner: false });
    const res = await exec.execute({
      type: "jira.before.read",
      payload: { mcpToolId: "jira_jira_issue_get", input: { issueKey: "NIM-1" } },
    });
    expect(res).toEqual({ status: "rejected", reason: BEFORE_READ_HITL_REFUSAL });
    expect(seen.prompts).toEqual([]);
    expect(seen.dispatched).toEqual([]);
    db.close();
  });

  test("a user-MCP before-read type (I42 floor) is refused the same way", async () => {
    const { exec, seen } = executorHarness({ withRunner: false });
    const res = await exec.execute({ type: "mcp_notes.before.read", payload: {} });
    expect(res).toEqual({ status: "rejected", reason: BEFORE_READ_HITL_REFUSAL });
    expect(seen.prompts).toEqual([]);
  });
});

describe("the owner's prompt text shows the before-state", () => {
  test("the CLI prompt carries a Before: block after the new values", async () => {
    const { exec, seen } = executorHarness({ readReply: { summary: "old title" } });
    await exec.execute(WRITE);
    const prompt = seen.prompts[0] ?? "";
    expect(prompt).toContain("Requested by: the model");
    expect(prompt).toContain('  Summary: "new"');
    expect(prompt.indexOf('  Summary: "new"')).toBeLessThan(prompt.indexOf("Before:"));
    expect(prompt).toContain("Before:\n  Summary: old title");
  });

  test("an unavailable read is one fixed line", async () => {
    const { exec, seen } = executorHarness({});
    await exec.execute(WRITE, { beforeReaderUnlisted: true });
    expect(seen.prompts[0]).toContain("Before: unavailable (failed)");
  });
});

describe("before-state captures for an inverse (Phase 10 IC5a, D3)", () => {
  const captureReader = (pick: BeforeCaptures["pick"]): BeforeStateReader => ({
    ...READER,
    captures: { keys: ["summary"], pick },
  });
  const validPick = (reply: unknown): Record<string, string> => ({
    summary: String((reply as { summary?: unknown }).summary),
  });

  test("a successful read reports the validated capture once, with the action, and shows the same fields", async () => {
    const calls: Array<{ action: PlannedAction; captured: unknown }> = [];
    const withCap = createBeforeStateRunner({
      rows: [rowWith(captureReader(validPick))],
      onCaptured: (action, captured) => calls.push({ action, captured }),
    });
    const without = createBeforeStateRunner({ rows: [rowWith(READER)] });
    const a = await withCap.read(WRITE, opsReturning({ summary: "old" }));
    const b = await without.read(WRITE, opsReturning({ summary: "old" }));
    expect(a).toEqual(b);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.captured).toEqual({ summary: "old" });
    expect(calls[0]?.action).toBe(WRITE);
    expect(Object.isFrozen(calls[0]?.captured)).toBe(true);
    expect(JSON.stringify(a)).not.toContain("captured");
  });

  test("no observer means no pick at all", async () => {
    let picks = 0;
    const runner = createBeforeStateRunner({
      rows: [
        rowWith(
          captureReader((r) => {
            picks++;
            return validPick(r);
          }),
        ),
      ],
    });
    await runner.read(WRITE, opsReturning({ summary: "old" }));
    expect(picks).toBe(0);
  });

  test("a row whose reader declares no captures reports nothing", async () => {
    const calls: unknown[] = [];
    const runner = createBeforeStateRunner({
      rows: [rowWith(READER)],
      onCaptured: (_a, c) => calls.push(c),
    });
    await runner.read(WRITE, opsReturning({ summary: "old" }));
    expect(calls).toEqual([]);
  });

  test("an unavailable read reports nothing", async () => {
    const calls: unknown[] = [];
    const runner = createBeforeStateRunner({
      rows: [rowWith(captureReader(validPick))],
      onCaptured: (_a, c) => calls.push(c),
    });
    const out = await runner.read(WRITE, {
      gate: async () => "proceed",
      dispatch: async () => {
        throw new Error("boom");
      },
    });
    expect(out).toEqual({ status: "unavailable", reason: "failed" });
    expect(calls).toEqual([]);
  });

  test("an invalid capture is dropped and never changes what the owner is shown", async () => {
    const bad: Array<(r: unknown) => unknown> = [
      () => ({ summary: "x", extra: "y" }),
      () => ({ other: "x" }),
      () => ({ summary: "" }),
      () => ({ summary: "a".repeat(513) }),
      () => ({ summary: 5 }),
      () => "text",
      () => null,
      () => {
        throw new Error("no value");
      },
    ];
    for (const pick of bad) {
      const calls: unknown[] = [];
      const runner = createBeforeStateRunner({
        rows: [rowWith(captureReader(pick as never))],
        onCaptured: (_a, c) => calls.push(c),
      });
      const out = await runner.read(WRITE, opsReturning({ summary: "old" }));
      expect(out).toEqual({ status: "ok", fields: [{ label: "Summary", value: "old" }] });
      expect(calls).toEqual([]);
    }
    const edge = createBeforeStateRunner({
      rows: [rowWith(captureReader(() => ({ summary: "a".repeat(512) })))],
      onCaptured: (_a, c) => edge_calls.push(c),
    });
    const edge_calls: unknown[] = [];
    await edge.read(WRITE, opsReturning({ summary: "old" }));
    expect(edge_calls).toHaveLength(1);
  });
});

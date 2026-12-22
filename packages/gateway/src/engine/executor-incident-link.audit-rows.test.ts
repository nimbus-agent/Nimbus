import { describe, expect, test } from "bun:test";
import {
  SYNTH_PREPARE_IDS,
  synthBoundRow,
} from "../connectors/connector-writes/bound-fixtures.test-helpers.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import type { BeforeStateRunner } from "./before-state.ts";
import { NO_POLICY_OVERLAY, ToolExecutor, type WriteTable } from "./executor.ts";
import {
  type Harness,
  harness,
  LINK,
  linked,
  MERGE_TEXT,
  PLAIN,
  PREFIX,
  rowOf,
} from "./testing/executor-incident-link.test-helpers.ts";
import type { ConsentChannel, PlannedAction } from "./types.ts";

const OTHER_LINK = Object.freeze({ id: "inc_fedcba9876543210", version: 7 });
const MERGE: PlannedAction = {
  type: "github.pr.merge",
  payload: { mcpToolId: "github_pr_merge", input: { owner: "acme", repo: "api", pullNumber: 42 } },
};
const NOT_HITL: PlannedAction = { type: "search.run", payload: { q: "x" } };

/** A read row: the link, the owning action's step identity, then the sub-step marker and the action. */
const SUB_STEP_HEAD = /^{"incident":{[^}]*},"step":"[0-9a-f]{16}","subStep":true,"action"/;
const stepOf = (json: string): string | undefined => /"step":"([0-9a-f]{16})"/.exec(json)?.[1];

describe("3.1 the audit row starts with the link, whatever the verdict", () => {
  test("approved, rejected and not_required rows all start at offset 0", async () => {
    const approved = harness();
    await approved.exec.execute(linked(PLAIN));
    expect(rowOf(approved).startsWith(PREFIX)).toBe(true);
    const rejected = harness({ approve: false });
    await rejected.exec.execute(linked(PLAIN));
    expect(rejected.audits.at(-1)?.hitlStatus).toBe("rejected");
    expect(rowOf(rejected).startsWith(PREFIX)).toBe(true);
    const plain = harness();
    await plain.exec.execute(linked(NOT_HITL));
    expect(plain.audits.at(-1)?.hitlStatus).toBe("not_required");
    expect(rowOf(plain).startsWith(PREFIX)).toBe(true);
    // a not-prompted row has no prompt keys
    expect(rowOf(plain)).not.toContain("promptSha256");
  });

  test("3.4 the link appears exactly once in the stored row", async () => {
    const h = harness();
    await h.exec.execute(linked(PLAIN));
    expect(rowOf(h).split("inc_0123456789abcdef")).toHaveLength(2);
    expect(rowOf(h)).toContain('"action":{"type":"email.send"');
  });
});

describe("3.2 / 2.7 a sub-step carries the parent's link and no prompt keys", () => {
  /** A before-state runner that makes one gated, dispatched read for any action (the real runner's shape). */
  const readOnce: BeforeStateRunner = {
    rows: CONNECTOR_WRITE_ROWS,
    read: async (_action, ops) => {
      const read: PlannedAction = {
        type: "email.before.read",
        payload: { mcpToolId: "email_get" },
      };
      const g = await ops.gate(read);
      if (g === "proceed") await ops.dispatch(read);
      return undefined;
    },
  };

  test("a before-state read of a linked write carries the same link and no prompt keys; of an unlinked write, none", async () => {
    const h = harness({ runner: readOnce });
    // the runner only runs for rows with a preview; use a templated write
    await h.exec.execute(
      linked({
        type: "jira.issue.create",
        payload: { mcpToolId: "jira_issue_create", input: { projectKey: "ENG", summary: "s" } },
      }),
    );
    const reads = h.audits.filter((a) => a.actionType === "email.before.read");
    expect(reads.length).toBeGreaterThan(0);
    for (const r of reads) {
      expect(r.actionJson.startsWith(PREFIX)).toBe(true);
      expect(r.actionJson).toMatch(SUB_STEP_HEAD);
      expect(r.actionJson).not.toContain("promptSha256");
    }
    const u = harness({ runner: readOnce });
    await u.exec.execute({
      type: "jira.issue.create",
      payload: { mcpToolId: "jira_issue_create", input: { projectKey: "ENG", summary: "s" } },
    });
    for (const a of u.audits) expect(a.actionJson.startsWith('{"incident"')).toBe(false);
  });

  test("a prepare read of a linked bound write carries the link; the write's own row has the prompt keys", async () => {
    const table: WriteTable = { rows: [synthBoundRow(3)], prepareToolIds: SYNTH_PREPARE_IDS };
    const h = harness({ table, typed: "iac/prod" });
    const action: PlannedAction = {
      type: "iac.terraform.apply",
      payload: { mcpToolId: "iac_synth_apply", input: { dir: "prod" } },
    };
    const r = await h.exec.execute(linked(action));
    expect(r.status).toBe("ok");
    const prepare = h.audits.filter((a) => a.actionType.endsWith(".write.prepare"));
    expect(prepare.length).toBeGreaterThan(0);
    for (const p of prepare) {
      expect(p.actionJson.startsWith(PREFIX)).toBe(true);
      expect(p.actionJson).toMatch(SUB_STEP_HEAD);
      expect(p.actionJson).not.toContain("promptSha256");
    }
    const write = h.audits.find((a) => a.actionType === "iac.terraform.apply");
    expect(write?.actionJson.startsWith(PREFIX)).toBe(true);
    // the write's own row is a gate row: no sub-step marker
    expect(write?.actionJson).not.toContain('"subStep"');
    expect(write?.actionJson).toContain('"promptSha256"');
    // the ledger rows of the sub-steps carry the link too
    const ledger = h.egress.filter((e) => e.method.endsWith(".write.prepare"));
    expect(ledger.length).toBeGreaterThan(0);
    for (const e of ledger) expect(e.payloadSummary.startsWith('{"incident"')).toBe(true);
  });
});

describe("3.2b every row of one linked action shares its step identity; two actions never do", () => {
  const readOnce: BeforeStateRunner = {
    rows: CONNECTOR_WRITE_ROWS,
    read: async (_action, ops) => {
      const read: PlannedAction = {
        type: "email.before.read",
        payload: { mcpToolId: "email_get" },
      };
      const g = await ops.gate(read);
      if (g === "proceed") await ops.dispatch(read);
      return undefined;
    },
  };
  const create: PlannedAction = {
    type: "jira.issue.create",
    payload: { mcpToolId: "jira_issue_create", input: { projectKey: "ENG", summary: "s" } },
  };

  test("the read rows and the gate row carry one step; a second action gets another", async () => {
    const h = harness({ runner: readOnce });
    await h.exec.execute(linked(create));
    const first = h.audits.map((a) => stepOf(a.actionJson));
    expect(first.length).toBeGreaterThan(1);
    expect(first[0]).toBeDefined();
    expect(new Set(first).size).toBe(1);
    await h.exec.execute(linked(create));
    const all = h.audits.map((a) => stepOf(a.actionJson));
    expect(new Set(all).size).toBe(2);
  });

  test("an UNLINKED action's rows carry no step", async () => {
    const h = harness({ runner: readOnce });
    await h.exec.execute(create);
    for (const a of h.audits) expect(a.actionJson).not.toContain('"step"');
  });
});

describe("3.7 the prompt the owner was shown is what the row hashes", () => {
  const sha = (s: string): string => new Bun.CryptoHasher("sha256").update(s).digest("hex");
  const parse = (h: Harness): Record<string, unknown> =>
    JSON.parse(rowOf(h)) as Record<string, unknown>;

  test("a plain approval: promptSha256 is the SHA-256 of the string the channel received", async () => {
    const h = harness();
    await h.exec.execute(linked(PLAIN));
    const row = parse(h);
    expect(row["promptSha256"]).toBe(sha(h.prompts[0] ?? ""));
    expect(row["prompt"]).toBe(h.prompts[0]);
    expect("promptCut" in row).toBe(false);
  });

  test("a Wave 4 row: the hash includes the typed-confirm line the channel received", async () => {
    const h = harness();
    await h.exec.execute(linked(MERGE));
    const shown = h.confirmed[0]?.prompt ?? "";
    expect(shown).toContain(MERGE_TEXT);
    expect(shown.endsWith(`type exactly: ${MERGE_TEXT}`) || shown.includes(MERGE_TEXT)).toBe(true);
    const row = parse(h);
    expect(row["promptSha256"]).toBe(sha(shown));
    expect(String(row["prompt"])).toContain(MERGE_TEXT);
    expect(row["confirm"]).toBe("matched");
  });

  test("a denied prompt still records what was shown", async () => {
    const h = harness({ approve: false });
    await h.exec.execute(linked(PLAIN));
    expect(parse(h)["promptSha256"]).toBe(sha(h.prompts[0] ?? ""));
  });

  test("a Wave 4 action on a channel that cannot take typed text records no prompt: nothing was shown", async () => {
    const audits: string[] = [];
    const consent: ConsentChannel = {
      requestApproval: async () => ({ approved: true, answerSource: "human" as const }),
    };
    const exec = new ToolExecutor(
      consent,
      { recordAudit: (e) => audits.push(e.actionJson) },
      { dispatch: async () => ({ ok: true }) },
      undefined,
      { append: () => {} },
      NO_POLICY_OVERLAY,
      undefined,
      { userMcpWriteGrants: () => [] },
    );
    const r = await exec.execute(linked(MERGE));
    expect(r.status).toBe("rejected");
    const row = audits.at(-1) ?? "";
    expect(row.startsWith(PREFIX)).toBe(true);
    expect(row).toContain('"confirm":"unsupported_channel"');
    expect(row).not.toContain("promptSha256");
    expect(row).not.toContain('"prompt"');
  });

  test("an UNLINKED Wave 4 action: the channel gets the same bytes as before, and the row has no prompt keys", async () => {
    const h = harness();
    await h.exec.execute(MERGE);
    const shown = h.confirmed[0]?.prompt ?? "";
    expect(shown.split("\n\n").at(-1)).toContain(MERGE_TEXT);
    expect(rowOf(h)).not.toContain("promptSha256");
    expect(rowOf(h)).not.toContain('"prompt"');
  });
});

describe("3.3 an unlinked action's rows are byte-identical to before", () => {
  test("golden rows for a plain, a workflow and an agent-door-shaped action", async () => {
    const plain = harness();
    await plain.exec.execute(PLAIN);
    expect(rowOf(plain)).toBe(
      '{"action":{"type":"email.send","payload":{"to":"a@b.c"}},"answerSource":"human"}',
    );
    expect(plain.egress[0]?.payloadSummary).toBe('{"to":"a@b.c"}');
    const wf = harness();
    await wf.exec.execute({
      type: "email.send",
      payload: { to: "a@b.c" },
      provenance: {
        kind: "owner_workflow",
        workflowId: "w",
        workflowSha256: "0".repeat(64),
        stepIndex: 1,
        runId: "r",
        trigger: "owner_cli",
        fieldSources: {},
      },
    });
    expect(rowOf(wf)).toBe(
      '{"action":{"type":"email.send","provenance":{"kind":"owner_workflow","workflowId":"w","workflowSha256":"0000000000000000000000000000000000000000000000000000000000000000","stepIndex":1,"runId":"r","trigger":"owner_cli"},"payload":{"to":"a@b.c"}},"answerSource":"human"}',
    );
    const model = harness();
    await model.exec.execute({ ...PLAIN, origin: "model" });
    expect(rowOf(model)).toBe(
      '{"action":{"type":"email.send","payload":{"to":"a@b.c"},"origin":"model"},"answerSource":"human"}',
    );
    const w4 = harness();
    await w4.exec.execute(MERGE);
    expect(rowOf(w4)).toBe(
      '{"action":{"type":"github.pr.merge","payload":{"mcpToolId":"github_pr_merge","input":{"owner":"acme","repo":"api","pullNumber":42}}},"answerSource":"human","confirm":"matched"}',
    );
  });
});

describe("3.5 the stored prompt is capped by its ESCAPED length, so the link and the hash are never cut", () => {
  const rowFor = async (body: string): Promise<{ row: string; shown: string }> => {
    const h = harness();
    await h.exec.execute(linked({ type: "email.send", payload: { body } }));
    return { row: rowOf(h), shown: h.prompts[0] ?? "" };
  };

  test("a 3,000 character prompt is cut, flagged, and the action tail (not the keys before it) is what the row cap cuts", async () => {
    const { row } = await rowFor("x".repeat(3000));
    expect(row.startsWith(PREFIX)).toBe(true);
    expect(row).toContain('"promptCut":true');
    const idx = row.indexOf('"prompt":"');
    expect(row.indexOf('"promptSha256"')).toBeGreaterThan(0);
    expect(idx).toBeGreaterThan(row.indexOf('"promptSha256"'));
    // the 4,096-character row cap cut the TAIL (the action's payload), never the keys before it
    expect(row.endsWith("…[truncated]")).toBe(true);
    expect(row.indexOf('"action":{"type":"email.send"')).toBeGreaterThan(idx);
  });

  test("a prompt of 1,000 control characters is cut by ESCAPED length and the row still holds the action type", async () => {
    const { row } = await rowFor("\u0001".repeat(1000));
    expect(row.startsWith(PREFIX)).toBe(true);
    expect(row).toContain('"promptCut":true');
    expect(row.length).toBeLessThanOrEqual(4096 + "…[truncated]".length);
    expect(row).toContain('"promptSha256"');
  });

  test("a 1,200 character multibyte prompt is not cut", async () => {
    const { row } = await rowFor("é".repeat(400));
    expect(row).not.toContain("promptCut");
  });
});

describe("3.8 redaction of the stored prompt", () => {
  test("a credential-shaped substring is stored as [REDACTED] while the hash is of the shown text; link keys survive", async () => {
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const h = harness();
    await h.exec.execute(linked({ type: "email.send", payload: { note: secret } }));
    const row = JSON.parse(rowOf(h)) as Record<string, unknown>;
    expect(String(row["prompt"])).toContain("[REDACTED]");
    expect(String(row["prompt"])).not.toContain(secret);
    expect(row["promptSha256"]).toBe(
      new Bun.CryptoHasher("sha256").update(h.prompts[0] ?? "").digest("hex"),
    );
    expect(row["incident"]).toEqual({ id: LINK.id, version: LINK.version });
    expect(String(h.prompts[0])).toContain(secret);
  });
});

describe("3.9 the egress summary head", () => {
  test("a linked action's summary starts with the link", async () => {
    const h = harness();
    await h.exec.execute(linked(PLAIN));
    expect(h.egress[0]?.payloadSummary.startsWith(PREFIX)).toBe(true);
  });

  test("a payload `incident` key cannot replace the head's link (round-1 finding 2) and is absent from the summary", async () => {
    const h = harness();
    await h.exec.execute(
      linked({
        type: "email.send",
        payload: { incident: { id: "inc_spoofed", version: 99 }, to: "a@b.c" },
      }),
    );
    const s = h.egress[0]?.payloadSummary ?? "";
    expect(s.startsWith(PREFIX)).toBe(true);
    expect(s).not.toContain("inc_spoofed");
    expect(s).not.toContain("99");
  });

  test("two different links are two different heads", async () => {
    const a = harness();
    await a.exec.execute(linked(PLAIN, OTHER_LINK));
    expect(
      a.egress[0]?.payloadSummary.startsWith(
        '{"incident":{"id":"inc_fedcba9876543210","version":7}',
      ),
    ).toBe(true);
  });
});

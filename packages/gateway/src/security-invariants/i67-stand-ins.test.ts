import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read, readDirFiles } from "../../test/helpers/security-invariants.ts";
import { modelWriteRefusal } from "../connectors/connector-writes/model-write-refusals.ts";
import { NULL_EGRESS_SINK } from "../egress/egress-ledger.ts";
import { NO_POLICY_OVERLAY, ToolExecutor } from "../engine/executor.ts";
import type { GuardContext } from "../guard/guard-context.ts";
import { maskForAgent } from "../guard/mask.ts";
import { containsStandIn, STAND_IN_REFUSAL } from "../guard/stand-ins.ts";
import { LocalIndex } from "../index/local-index.ts";

// I67 (stand-ins coming back): an agent or the model is shown `<customer-email-N>` in place of a
// customer's address. Stand-ins are numbered per masked message, so one cannot be mapped back, and it
// must never be sent literally. The executor refuses an outside-origin action carrying one FIRST in its
// ordered gate checks (both `gate()` and `execute()` run them), and the shared door refusal
// `modelWriteRefusal` refuses a model, agent-door or standing-rule write carrying one (last, so a rule
// that refuses where it reads keeps its own refusal; nothing is allowed before it). Behaviour: `engine/executor.stand-in.test.ts`, `guard/stand-ins.test.ts` and
// `connectors/connector-writes/model-write-stand-in.test.ts`; this file pins the wiring and the
// masker-to-refusal round trip.

/** The text after `signature` up to the first `{`, then `length` characters of the body. */
async function bodyStart(rel: string, signature: RegExp, length: number): Promise<string> {
  const src = stripComments(await read(rel));
  const m = signature.exec(src);
  if (m === null) throw new Error(`not found: ${signature.source} in ${rel}`);
  const open = src.indexOf("{", m.index + m[0].length);
  return src.slice(open + 1, open + 1 + length).replaceAll(/\s+/g, " ");
}

const CTX: GuardContext = {
  salt: new Uint8Array(32).fill(3),
  own: { domains: new Set(["acme.io"]), addresses: new Set() },
};

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => db.close());

describe("I67 — a stand-in never goes out literally", () => {
  test("executor.ts: the stand-in refusal is the first of runGateChecks' ordered checks after I69's", async () => {
    const head = await bodyStart(
      "packages/gateway/src/engine/executor.ts",
      /private\s+async\s+runGateChecks\s*\([^)]*\)\s*:\s*Promise<HitlStatus>/,
      400,
    );
    expect(head.trimStart()).toStartWith(
      'if (caughtHoneytoken(action, "action", action.type)) { record.honeytoken = true; return refuseGate(record, HONEYTOKEN_REFUSAL); } else if (isOutsideOrigin(action) && containsStandIn(action.payload)) { return refuseGate(record, STAND_IN_REFUSAL); }',
    );
  });

  test("model-write-refusals.ts: modelWriteRefusal ends with the stand-in check, so every write it allows passed it", async () => {
    const src = stripComments(
      await read("packages/gateway/src/connectors/connector-writes/model-write-refusals.ts"),
    );
    const start = src.indexOf("export function modelWriteRefusal(");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("\n}\n", start);
    const body = src.slice(start, end).replaceAll(/\s+/g, " ");
    expect(body).toEndWith(
      "const kb = knowledgeBaseRefusal(toolId, input, ctx.kb); return kb ?? (containsStandIn(input) ? STAND_IN_REFUSAL : undefined);",
    );
    // Every other exit returns a refusal, never `undefined`, so nothing is allowed before the check.
    const returns = body.match(/return [^;]+;/g) ?? [];
    expect(returns.filter((r) => /undefined/.test(r))).toEqual([
      "return kb ?? (containsStandIn(input) ? STAND_IN_REFUSAL : undefined);",
    ]);
  });

  test("the stand-in pattern is defined once, in guard/stand-in-format.ts", async () => {
    const defining = (await readDirFiles("packages/gateway/src"))
      .filter((f) => /<customer-\(email\|phone\|name\)/.test(stripComments(f.contents)))
      .map((f) => f.rel);
    expect(defining).toEqual(["guard/stand-in-format.ts"]);
    const leaf = stripComments(await read("packages/gateway/src/guard/stand-ins.ts"));
    expect(leaf).toContain('import { STAND_IN_RE } from "./stand-in-format.ts";');
  });

  test("round trip: what the masker writes is what the executor and the doors refuse", async () => {
    // A fresh index has never built the guard, so it is out of date: every email is masked.
    const masked = maskForAgent(db, CTX, { summary: "reply to jane@cust.com" }, 1_000);
    expect(JSON.stringify(masked)).not.toContain("jane@cust.com");
    expect(containsStandIn(masked)).toBe(true);
    const input = masked as Record<string, unknown>;

    expect(
      modelWriteRefusal("jira_issue_create", input, { chatops: undefined, kb: undefined }),
    ).toBe(STAND_IN_REFUSAL);

    let dispatched = 0;
    let asked = 0;
    const exec = new ToolExecutor(
      {
        requestApproval: async () => {
          asked++;
          return { approved: true, answerSource: "human" as const };
        },
      },
      { recordAudit: () => {} },
      {
        dispatch: async () => {
          dispatched++;
          return { ok: true };
        },
      },
      undefined,
      NULL_EGRESS_SINK,
      NO_POLICY_OVERLAY,
    );
    const out = await exec.execute({
      type: "slack.message.post",
      origin: "model",
      payload: { mcpToolId: "slack_message_post", input: { channel: "C1", ...input } },
    });
    expect(out).toEqual({ status: "rejected", reason: STAND_IN_REFUSAL });
    expect(asked).toBe(0);
    expect(dispatched).toBe(0);
  });
});

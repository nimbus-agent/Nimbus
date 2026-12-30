import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import {
  censusCapabilities,
  censusPrepareReply,
  egressRows,
  freshEgressDb,
  read,
  writesUnderTest,
} from "../../test/helpers/security-invariants.ts";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { makeEgressSink } from "../egress/egress-ledger.ts";
import { serviceOf } from "../engine/service-of.ts";
import { extractToolInput } from "../engine/tool-input.ts";

describe("I29 — egress-ledger completeness over the executor chokepoint", () => {
  test("egress.prune is in the I2 HITL frozen set", async () => {
    const { HITL_REQUIRED } = await import("../engine/executor.ts");
    expect(HITL_REQUIRED.has("egress.prune")).toBe(true);
  });

  test("executor.gate appends an egress row before dispatch, blocks on deny, aborts on append failure", async () => {
    const { ToolExecutor } = await import("../engine/executor.ts");
    const order: string[] = [];
    const appended: Array<{ resultStatus: string }> = [];
    const consent = {
      requestApproval: async () => ({ approved: true, answerSource: "human" as const }),
    };
    const audit = { recordAudit: () => {} };
    const connectors = {
      dispatch: async () => {
        order.push("dispatch");
        return {};
      },
    };
    const sink = {
      append: (e: { resultStatus: string }) => {
        order.push("append");
        appended.push(e);
      },
    };
    const exec = new ToolExecutor(consent, audit, connectors, undefined, sink);
    await exec.execute({ type: "search.run", payload: {} });
    expect(order).toEqual(["append", "dispatch"]);

    // deny → blocked row, no dispatch
    const order2: string[] = [];
    const denyConsent = {
      requestApproval: async () => ({ approved: false, answerSource: "human" as const }),
    };
    const sink2 = { append: (e: { resultStatus: string }) => order2.push(e.resultStatus) };
    const connectors2 = {
      dispatch: async () => {
        order2.push("dispatch");
        return {};
      },
    };
    const exec2 = new ToolExecutor(denyConsent, audit, connectors2, undefined, sink2);
    await exec2.execute({ type: "email.send", payload: {} });
    expect(order2).toContain("blocked");
    expect(order2).not.toContain("dispatch");

    // append throws → abort
    const throwingSink = {
      append: () => {
        throw new Error("x");
      },
    };
    const connectors3 = { dispatch: async () => ({}) };
    const exec3 = new ToolExecutor(consent, audit, connectors3, undefined, throwingSink);
    await expect(exec3.execute({ type: "search.run", payload: {} })).rejects.toThrow();
  });

  /** A pinned write goes out only after two equal reads of the column; the reads are stubbed. */
  const pinnedReads = (type: string) =>
    CONNECTOR_WRITE_ROWS.some((r) => r.actionType === type && r.before?.pin !== undefined)
      ? {
          beforeState: {
            rows: CONNECTOR_WRITE_ROWS,
            read: async () => ({ status: "ok" as const, fields: [], pin: "unchanged" }),
          },
        }
      : {};

  test("every connector write prompts the owner and appends exactly one egress row BEFORE dispatch", async () => {
    const { ToolExecutor } = await import("../engine/executor.ts");
    const failures: string[] = [];
    for (const { label, action } of writesUnderTest()) {
      const db = freshEgressDb();
      let prompts = 0;
      let dispatches = 0;
      let rowsAtDispatch = -1;
      // A bound write (D1c) runs its prepare read first: one more audited and ledgered row, before it.
      const boundRow = CONNECTOR_WRITE_ROWS.find(
        (r) => r.actionType === action.type && r.bound !== undefined,
      );
      const prepared = censusPrepareReply(
        boundRow,
        extractToolInput(action) as Record<string, unknown>,
      );
      const rowsExpected = boundRow === undefined ? 1 : 2;
      const exec = new ToolExecutor(
        {
          requestApproval: async () => {
            prompts += 1;
            return { approved: true, answerSource: "human" as const };
          },
          // A wave 4 write is approved by typing its confirm text; this owner types it exactly.
          requestConfirmedApproval: async (req) => {
            prompts += 1;
            return { approved: true, typed: req.confirmText, answerSource: "human" as const };
          },
        },
        { recordAudit: () => {} },
        {
          dispatch: async (a: { type: string }) => {
            if (prepared !== undefined && a.type.endsWith(".write.prepare")) return prepared;
            dispatches += 1;
            rowsAtDispatch = egressRows(db).length;
            return {};
          },
          ...censusCapabilities(boundRow),
        },
        undefined,
        makeEgressSink(db),
        undefined,
        undefined,
        pinnedReads(action.type),
      );
      await exec.execute(action);
      const rows = egressRows(db);
      // A row the gate refuses itself (D2: the Pulumi apply) asks nobody and dispatches nothing,
      // but is still ledgered, blocked.
      if (
        CONNECTOR_WRITE_ROWS.some((r) => r.actionType === action.type && r.refuse !== undefined)
      ) {
        if (prompts !== 0 || dispatches !== 0) failures.push(`${label}: a refused row ran`);
        if (rows.length !== 1 || rows[0]?.resultStatus !== "blocked") {
          failures.push(`${label}: a refused row is not one blocked row`);
        }
        db.close();
        continue;
      }
      if (prompts !== 1) failures.push(`${label}: consent asked ${prompts} times`);
      if (dispatches !== 1) failures.push(`${label}: dispatched ${dispatches} times`);
      if (rowsAtDispatch !== rowsExpected) {
        failures.push(`${label}: ${rowsAtDispatch} rows at dispatch`);
      }
      const row = rows.at(-1);
      if (rows.length !== rowsExpected || row === undefined) {
        failures.push(`${label}: ${rows.length} rows after`);
      } else {
        if (row.resultStatus !== "authorized")
          failures.push(`${label}: result ${row.resultStatus}`);
        if (row.hitlStatus !== "approved") failures.push(`${label}: hitl ${row.hitlStatus}`);
        if (row.destination !== serviceOf(action.type)) {
          failures.push(`${label}: destination ${row.destination}`);
        }
      }
      db.close();
    }
    expect(failures).toEqual([]);
  });

  test("a denied write appends one blocked row and dispatches nothing", async () => {
    const { ToolExecutor } = await import("../engine/executor.ts");
    const failures: string[] = [];
    for (const { label, action } of writesUnderTest()) {
      const db = freshEgressDb();
      let prompts = 0;
      let dispatches = 0;
      let discards = 0;
      // A bound write (D1c) is prepared before anyone is asked: its read is ledgered, then denied.
      const boundRow = CONNECTOR_WRITE_ROWS.find(
        (r) => r.actionType === action.type && r.bound !== undefined,
      );
      const prepared = censusPrepareReply(
        boundRow,
        extractToolInput(action) as Record<string, unknown>,
      );
      const exec = new ToolExecutor(
        {
          requestApproval: async () => {
            prompts += 1;
            return { approved: false, answerSource: "human" as const };
          },
          requestConfirmedApproval: async () => {
            prompts += 1;
            return { approved: false, typed: "", answerSource: "human" as const };
          },
        },
        { recordAudit: () => {} },
        {
          dispatch: async (a: { type: string }) => {
            if (prepared !== undefined && a.type.endsWith(".write.prepare")) return prepared;
            // D2 (static D43): the gateway's own cleanup of the unused change set is the one
            // dispatch a declined write may be followed by; it is counted apart.
            if (a.type === "iac.cloudformation.changeset.discard") {
              discards += 1;
              return {};
            }
            dispatches += 1;
            return {};
          },
          ...censusCapabilities(boundRow),
        },
        undefined,
        makeEgressSink(db),
        undefined,
        undefined,
        pinnedReads(action.type),
      );
      const r = await exec.execute(action);
      const rows = egressRows(db);
      const refusedRow = CONNECTOR_WRITE_ROWS.some(
        (x) => x.actionType === action.type && x.refuse !== undefined,
      );
      if (prompts !== (refusedRow ? 0 : 1))
        failures.push(`${label}: consent asked ${prompts} times`);
      if (r.status !== "rejected") failures.push(`${label}: status ${r.status}`);
      if (dispatches !== 0) failures.push(`${label}: dispatched`);
      // The discard follows only a declined CloudFormation deploy, with its own ledger row.
      const discarding = action.type === "iac.cloudformation.deploy";
      if (discards !== (discarding ? 1 : 0)) failures.push(`${label}: ${discards} discards`);
      const want = (boundRow === undefined ? 1 : 2) + (discarding ? 1 : 0);
      const writeRow = rows.at(discarding ? -2 : -1);
      if (rows.length !== want || writeRow?.resultStatus !== "blocked") {
        failures.push(`${label}: rows ${JSON.stringify(rows)}`);
      }
      if (discarding && rows.at(-1)?.hitlStatus !== "not_required") {
        failures.push(`${label}: the discard is not its own not_required row`);
      }
      db.close();
    }
    expect(failures).toEqual([]);
  });

  test("a failed append dispatches nothing", async () => {
    const { ToolExecutor } = await import("../engine/executor.ts");
    const failures: string[] = [];
    for (const { label, action } of writesUnderTest()) {
      let dispatches = 0;
      const exec = new ToolExecutor(
        {
          requestApproval: async () => ({ approved: true, answerSource: "human" as const }),
          requestConfirmedApproval: async (req) => ({
            approved: true,
            typed: req.confirmText,
            answerSource: "human" as const,
          }),
        },
        { recordAudit: () => {} },
        {
          dispatch: async () => {
            dispatches += 1;
            return {};
          },
        },
        undefined,
        {
          append: () => {
            throw new Error("append failed");
          },
        },
        undefined,
        undefined,
        pinnedReads(action.type),
      );
      let threw = false;
      try {
        await exec.execute(action);
      } catch {
        threw = true;
      }
      if (!threw) failures.push(`${label}: execute did not reject`);
      if (dispatches !== 0) failures.push(`${label}: dispatched after a failed append`);
    }
    expect(failures).toEqual([]);
  });

  test("the coverage set is the whole table", () => {
    expect(CONNECTOR_WRITE_ROWS).toHaveLength(207);
    expect(writesUnderTest()).toHaveLength(CONNECTOR_WRITE_ROWS.length + 4);
  });
});

describe("I29 — the ChatOps watcher notice is ledgered before the post and fails closed", () => {
  test("the watcherNotice kind is in the total ChatPostKind record with its own method", async () => {
    const src = await read("packages/gateway/src/egress/chatops-egress.ts");
    expect(src).toContain('| "watcherNotice"');
    expect(src).toContain('watcherNotice: "chatops.watcherNotice"');
    expect(src).toContain('watcherNotice: wrap("watcherNotice")');
  });

  test("the boot's watcher dispatcher posts through posts.watcherNotice and no other kind", async () => {
    const src = stripComments(await read("packages/gateway/src/chatops/chatops-boot.ts"));
    expect(src).toMatch(
      /watcherNoticeDispatcher = new ReplyDispatcher\(\{\s*post: posts\.watcherNotice,/,
    );
    expect(src).toMatch(
      /postWatcherNotice: \(namespace, text\) =>\s*cfg\.slackEnabled\s*\?\s*watcherNoticeDispatcher\.send\(/,
    );
  });

  test("a watcher notice appends one row BEFORE the post, and a failed append posts nothing", async () => {
    const { buildLedgeredChatPosts } = await import("../egress/chatops-egress.ts");
    const { runIndexedSchemaMigrations } = await import("../index/migrations/runner.ts");
    const { CURRENT_SCHEMA_VERSION } = await import("../index/local-index.ts");
    const { listEgress } = await import("../egress/egress-verify.ts");
    const { EgressAppendFailedError } = await import("../egress/model-egress.ts");
    const db = new Database(":memory:");
    runIndexedSchemaMigrations(db, CURRENT_SCHEMA_VERSION);
    const salt = Buffer.alloc(32, 3).toString("base64");
    const order: string[] = [];
    const posts = buildLedgeredChatPosts(
      db,
      async () => {
        order.push(`post-with-${String(listEgress(db, { limit: 10 }).length)}-rows`);
      },
      salt,
    );
    await posts.watcherNotice("slack", "C1", "Nimbus watcher notice");
    expect(order).toEqual(["post-with-1-rows"]);
    expect(listEgress(db, { limit: 10 }).map((r) => r.method)).toEqual(["chatops.watcherNotice"]);
    db.close();
    await expect(posts.watcherNotice("slack", "C1", "x")).rejects.toBeInstanceOf(
      EgressAppendFailedError,
    );
    expect(order).toEqual(["post-with-1-rows"]);
  });
});

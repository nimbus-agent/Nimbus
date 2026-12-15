// I66 / I29: through the REAL deps-read executor (real SQLite audit chain and egress ledger, a fake connector), each
// upstream search writes one `github.deps.read` egress row naming `github` BEFORE its dispatch, and a refused request
// writes none.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { makeEgressSink } from "../../egress/egress-ledger.ts";
import { buildDepsReadExecutor } from "../../engine/deps-read-executor.ts";
import type { PlannedAction } from "../../engine/types.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { readUpstreamIssues } from "./deps-upstream.ts";

let db: Database;
beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
});
afterEach(() => db.close());

const egressRows = (): number =>
  (db.query("SELECT COUNT(*) AS n FROM egress_ledger").get() as { n: number }).n;

describe("the upstream reader on the real deps-read executor", () => {
  test("one egress row per call, each appended before its dispatch; refusals write none", async () => {
    const dispatched: { type: string; tool: unknown; rowsAtDispatch: number }[] = [];
    const executor = buildDepsReadExecutor({
      localIndex: new LocalIndex(db),
      egressSink: makeEgressSink(db),
      dispatcher: {
        dispatch: async (a: PlannedAction) => {
          dispatched.push({
            type: a.type,
            tool: a.payload?.["mcpToolId"],
            rowsAtDispatch: egressRows(),
          });
          return { total_count: 2, incomplete_results: false, items: [] };
        },
      },
    });
    const out = await readUpstreamIssues(
      [
        { sourceRepoUrl: "https://github.com/lodash/lodash", to: "4.17.21" },
        { sourceRepoUrl: "https://github.com/lodash/lodash", to: "4.17.21" },
        { sourceRepoUrl: "https://github.com/acme/pay", to: "1.0.0" },
        { sourceRepoUrl: "https://evil.com/a/b", to: "1.0.0" },
        { sourceRepoUrl: "https://github.com/expressjs/express", to: "5.0.0" },
      ],
      {
        mode: "live",
        deps: {
          execute: (a) => executor.execute(a),
          githubIsDotcom: async () => true,
          ownRepos: () => new Set(["acme/pay"]),
          nowMs: () => Date.now(),
          deadlineMs: Date.now() + 15_000,
        },
      },
    );
    expect(out.map((o) => o.kind)).toEqual(["fetched", "fetched", "gap", "gap", "fetched"]);
    expect(dispatched).toEqual([
      { type: "github.deps.read", tool: "github_github_issue_search", rowsAtDispatch: 1 },
      { type: "github.deps.read", tool: "github_github_issue_search", rowsAtDispatch: 2 },
    ]);
    const rows = db
      .query(
        "SELECT destination, method, hitl_status, result_status FROM egress_ledger ORDER BY id",
      )
      .all();
    expect(rows).toEqual([
      {
        destination: "github",
        method: "github.deps.read",
        hitl_status: "not_required",
        result_status: "authorized",
      },
      {
        destination: "github",
        method: "github.deps.read",
        hitl_status: "not_required",
        result_status: "authorized",
      },
    ]);
  });

  test("offline writes nothing", async () => {
    await readUpstreamIssues([{ sourceRepoUrl: "https://github.com/a/b", to: "1.0.0" }], {
      mode: "offline",
    });
    expect(egressRows()).toBe(0);
  });
});

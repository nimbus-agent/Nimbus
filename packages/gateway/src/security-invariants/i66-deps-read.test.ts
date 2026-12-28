import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { stripComments } from "../../../../scripts/structure-audit/lib.ts";
import { read } from "../../test/helpers/security-invariants.ts";
import { DEPS_UPSTREAM_GAPS, readUpstreamIssues } from "../agents/_lib/deps-upstream.ts";
import { createConnectorDispatcher, type McpToolListingClient } from "../connectors/registry.ts";
import { makeEgressSink } from "../egress/egress-ledger.ts";
import { DEPS_READ_ACTION_TYPE } from "../engine/deps-read.ts";
import {
  buildDepsReadExecutor,
  type DepsReadExecutorParams,
} from "../engine/deps-read-executor.ts";
import { HITL_REQUIRED } from "../engine/executor.ts";
import type { PlannedAction } from "../engine/types.ts";
import { LocalIndex } from "../index/local-index.ts";

// I66 (Phase 12 slice 7): a `github.deps.read` action reaches only the GitHub connector's `github_issue_search`, only
// from the deps-update reader, only for a source repository re-validated at read time as a plain
// `https://github.com/<owner>/<repo>` that is not one of the owner's watched or indexed repos, only when the GitHub base
// is github.com, through a read-only executor with never-asked consent and no delegation, and it writes its I29 row
// before the dispatch. Behaviour is pinned in `agents/_lib/deps-upstream.test.ts` (every refusal, the shape check,
// the rendering, the budget and the cap), `agents/_lib/deps-upstream.egress.test.ts`, `connectors/registry-deps-read.test.ts`
// and `platform/deps-read-executor-slot.test.ts`; this file pins the wiring and the two executor properties.
describe("I66 - the deps-update upstream read is one gated, ledgered GitHub issue search", () => {
  const READER = "packages/gateway/src/agents/_lib/deps-upstream.ts";

  function scenario(policyRequires: boolean) {
    const db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    const count = (table: string): number =>
      (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    const seen = { dispatched: 0, egressAtDispatch: -1, auditAtDispatch: -1, prompts: 0 };
    const params: DepsReadExecutorParams = {
      localIndex: new LocalIndex(db),
      egressSink: makeEgressSink(db),
      policyHitl: { isHitlRequiredByPolicy: (t) => policyRequires && t.startsWith("github.") },
      dispatcher: {
        dispatch: async () => {
          seen.dispatched += 1;
          seen.egressAtDispatch = count("egress_ledger");
          seen.auditAtDispatch = count("audit_log");
          return { total_count: 0, incomplete_results: false, items: [] };
        },
      },
    };
    // A consent coordinator handed in anyway (as a spread of the owner-write arguments could) is never asked: the
    // builder takes none and binds the never-asked channel.
    const coordinator = {
      consentCoordinator: {
        requestConsent: async () => {
          seen.prompts += 1;
          return { approved: true, answerSource: "human" as const };
        },
      },
    };
    const executor = buildDepsReadExecutor({ ...params, ...coordinator } as DepsReadExecutorParams);
    return { db, count, seen, executor };
  }

  const action: PlannedAction = {
    type: DEPS_READ_ACTION_TYPE,
    payload: {
      mcpToolId: "github_github_issue_search",
      input: { owner: "lodash", repo: "lodash", text: "4.17.21", state: "open", perPage: 10 },
    },
  };

  test("1: static D53 holds over the real tree and the reader is anchored", async () => {
    const { checkDepsReadConfinement, RULE_ANCHORS } = await import(
      "../../../../scripts/structure-audit/check-nimbus-invariants.ts"
    );
    const { iterateSourceFiles } = await import("../../../../scripts/structure-audit/lib.ts");
    const files: { relPath: string; contents: string }[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(checkDepsReadConfinement(files)).toEqual([]);
    expect(files.some((f) => f.relPath === READER)).toBe(true);
    expect(RULE_ANCHORS).toContain(READER);
  });

  test("2: the type is not HITL-required (no frozen-set entry), and the dispatcher pins it to the issue search", async () => {
    expect(HITL_REQUIRED.has(DEPS_READ_ACTION_TYPE)).toBe(false);
    expect(HITL_REQUIRED.has("tool.save")).toBe(true); // the membership check can say yes
    const registry = stripComments(await read("packages/gateway/src/connectors/registry.ts"));
    expect(registry).toMatch(/assertDepsReadIsIssueSearch\(action\.type, resolvedKey\);/);
    expect(registry).toMatch(/!isDepsReadActionType\(actionType\)/);
    const ran: string[] = [];
    const tools: Record<string, { execute: () => Promise<unknown> }> = {};
    for (const k of [
      "github_github_issue_search",
      "github_github_issue_list",
      "github_github_pr_merge",
    ]) {
      tools[k] = { execute: async () => ran.push(k) };
    }
    const client: McpToolListingClient = { listTools: async () => tools };
    const d = createConnectorDispatcher(client);
    for (const key of ["github_github_issue_list", "github_github_pr_merge"]) {
      await expect(
        d.dispatch({ ...action, payload: { ...action.payload, mcpToolId: key } }),
      ).rejects.toThrow(/ERR_/);
    }
    await d.dispatch(action);
    expect(ran).toEqual(["github_github_issue_search"]);
  });

  test("3: the executor is the never-asked, undelegated shape; the I29 egress row and the audit row are written BEFORE the dispatch", async () => {
    const src = stripComments(await read("packages/gateway/src/engine/deps-read-executor.ts"));
    expect(src).toMatch(
      /newExecutorOnChannel\(p, NEVER_ASKED_CONSENT, undefined, \{\}, p\.localIndex\)/,
    );
    expect(src).not.toMatch(/\bdelegation\b|standingRules|beforeState|bindConsentChannel/);
    const s = scenario(false);
    try {
      const r = await s.executor.execute(action);
      expect(r.status).toBe("ok");
      expect(s.seen).toEqual({
        dispatched: 1,
        egressAtDispatch: 1,
        auditAtDispatch: 1,
        prompts: 0,
      });
      expect(
        s.db
          .query("SELECT destination, method, hitl_status, result_status FROM egress_ledger")
          .all(),
      ).toEqual([
        {
          destination: "github",
          method: "github.deps.read",
          hitl_status: "not_required",
          result_status: "authorized",
        },
      ]);
    } finally {
      s.db.close();
    }
  });

  test("4: an org policy requiring approval for github.* fails closed: zero prompts, no dispatch, a blocked row, the fixed Gap text", async () => {
    const s = scenario(true);
    try {
      const out = await readUpstreamIssues(
        [{ sourceRepoUrl: "https://github.com/lodash/lodash", to: "4.17.21" }],
        {
          mode: "live",
          deps: {
            execute: (a) => s.executor.execute(a),
            githubIsDotcom: async () => true,
            ownRepos: () => new Set(),
            nowMs: () => Date.now(),
            deadlineMs: Date.now() + 15_000,
          },
        },
      );
      expect(out).toEqual([
        {
          kind: "gap",
          code: "policy",
          reason: "the upstream read needs approval under your org policy; it was not made",
        },
      ]);
      expect(out[0]?.kind === "gap" ? out[0].reason : "").toBe(DEPS_UPSTREAM_GAPS.policy);
      expect(s.seen.prompts).toBe(0);
      expect(s.seen.dispatched).toBe(0);
      expect(s.db.query("SELECT hitl_status, result_status FROM egress_ledger").all()).toEqual([
        { hitl_status: "rejected", result_status: "blocked" },
      ]);
    } finally {
      s.db.close();
    }
  });

  test("5: the reader builds the one action and reaches the wire only through the injected executor, after re-validating", async () => {
    const src = stripComments(await read(READER));
    expect(src).not.toMatch(
      /\bfetch\s*\(|\bBun\.spawn\b|createConnectorDispatcher|\.dispatch\s*\(/,
    );
    expect(src).toMatch(/deps\.execute\(action\)/);
    expect(src).toMatch(/type: DEPS_READ_ACTION_TYPE,/);
    expect(src).toMatch(/mcpToolId: mcpClientToolKey\("github", DEPS_READ_TOOL_ID\)/);
    // The four refusals precede the search, in order: the URL, the owner's own repos, the GitHub base, the version.
    const v = src.slice(src.indexOf("async function validate("));
    const order = [
      "parseGithubSourceRepo(",
      "own().has(",
      "await dotcom()",
      "VERSION_RE.test(",
    ].map((m) => v.indexOf(m));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The issue link is rebuilt from the validated owner/repo; the reply's html_url is never read.
    expect(src).toMatch(/https:\/\/github\.com\/\$\{v\.owner\}\/\$\{v\.repo\}\/issues\//);
    expect(src).not.toMatch(/html_url/);
  });

  test("6: the handle is bound only on a gateway that is not demo-rooted (I41)", async () => {
    const main = stripComments(await read("packages/gateway/src/gateway-main.ts"));
    const bind = main.indexOf("platform.depsRead.bind(");
    expect(bind).toBeGreaterThan(-1);
    expect(main.lastIndexOf("if (platform.paths.demo !== true) {", bind)).toBeGreaterThan(
      main.lastIndexOf("\n  }\n", bind),
    );
  });
});

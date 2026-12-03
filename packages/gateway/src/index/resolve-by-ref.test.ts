import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { gitlabMrMetadata } from "../connectors/_lib/gitlab/events.ts";
import { gitlabPipelineMetadata } from "../connectors/_lib/gitlab/pipelines.ts";
import { bitbucketPrMetadata } from "../connectors/bitbucket-sync.ts";
import { circleciPipelineMetadata } from "../connectors/circleci-sync.ts";
import { githubActionsRunMetadata } from "../connectors/github-actions-sync.ts";
import { extractPrMetadataForIndex } from "../connectors/github-sync.ts";
import { runIndexedSchemaMigrations } from "./migrations/runner.ts";
import {
  BRANCH_SQL_CI,
  BRANCH_SQL_CI_ANY_SERVICE,
  BRANCH_SQL_PR,
  BRANCH_SQL_PR_ANY_SERVICE,
  NUMBER_SQL,
  resolveItemByNumber,
  resolveItemsByBranch,
} from "./resolve-by-ref.ts";

type Seed = {
  id: string;
  service?: string;
  type?: string;
  repo?: string;
  branch?: unknown;
  state?: unknown;
  number?: unknown;
  modified_at?: number;
  rawMetadata?: string | null;
};

function seeded(rows: Seed[]): Database {
  const db = new Database(":memory:");
  runIndexedSchemaMigrations(db, 112);
  for (const r of rows) {
    const meta =
      r.rawMetadata !== undefined
        ? r.rawMetadata
        : JSON.stringify({
            repo: r.repo ?? "acme/web",
            ...(r.branch === undefined ? {} : { branch: r.branch }),
            ...(r.state === undefined ? {} : { state: r.state }),
            ...(r.number === undefined ? {} : { number: r.number }),
            body: "secret-body",
          });
    db.run(
      "INSERT INTO item (id, service, type, external_id, title, url, metadata, modified_at, synced_at) VALUES (?, ?, ?, ?, 'T', 'https://x/y', ?, ?, 1)",
      [r.id, r.service ?? "github", r.type ?? "pr", `e-${r.id}`, meta, r.modified_at ?? 1],
    );
  }
  return db;
}

const q = { type: "pr", repo: "acme/web", branch: "feature/x", service: "github" } as const;

describe("resolveItemsByBranch", () => {
  test("open PR ranks first even behind six newer closed PRs", () => {
    const rows: Seed[] = [];
    for (let i = 0; i < 6; i++) {
      rows.push({
        id: `c${i}`,
        branch: "feature/x",
        state: i % 2 ? "closed" : "merged",
        modified_at: 200 + i * 100,
      });
    }
    rows.push({ id: "open", branch: "feature/x", state: "open", modified_at: 100 });
    const out = resolveItemsByBranch(seeded(rows), q);
    expect(out.found).toBe(true);
    if (out.found) {
      expect(out.match.state).toBe("open");
      expect(out.candidates).toHaveLength(5);
      expect(out.candidates[0]?.id).toBe("open");
    }
  });

  test("unknown and missing state sort after open", () => {
    const out = resolveItemsByBranch(
      seeded([
        { id: "none", branch: "feature/x", modified_at: 900 },
        { id: "weird", branch: "feature/x", state: "limbo", modified_at: 800 },
        { id: "open", branch: "feature/x", state: "open", modified_at: 1 },
      ]),
      q,
    );
    expect(out.found && out.candidates.map((c) => c.id)).toEqual(["open", "none", "weird"]);
  });

  test("scoped to repo and type", () => {
    const out = resolveItemsByBranch(
      seeded([
        { id: "web", branch: "feature/x", repo: "acme/web" },
        { id: "api", branch: "feature/x", repo: "acme/api" },
        { id: "ci", branch: "feature/x", repo: "acme/web", type: "ci_run" },
      ]),
      q,
    );
    expect(out.found && out.candidates.map((c) => c.id)).toEqual(["web"]);
  });

  test("ci_run with no service searches every CI service", () => {
    const db = seeded([
      { id: "gha", service: "github_actions", type: "ci_run", branch: "feature/x", modified_at: 5 },
      { id: "cc", service: "circleci", type: "ci_run", branch: "feature/x", modified_at: 9 },
    ]);
    const base = { type: "ci_run", repo: "acme/web", branch: "feature/x" } as const;
    const all = resolveItemsByBranch(db, base);
    expect(all.found && all.candidates.map((c) => c.id)).toEqual(["cc", "gha"]);
    const one = resolveItemsByBranch(db, { ...base, service: "circleci" });
    expect(one.found && one.candidates.map((c) => c.id)).toEqual(["cc"]);
  });

  test("branch match is case-sensitive", () => {
    const db = seeded([{ id: "a", branch: "Feature/X" }]);
    expect(resolveItemsByBranch(db, q)).toEqual({ found: false });
  });

  test("non-string branch or state is omitted", () => {
    const db = seeded([
      { id: "a", branch: "feature/x", state: ["open"] },
      { id: "b", branch: { a: 1 } },
    ]);
    const out = resolveItemsByBranch(db, q);
    expect(out.found).toBe(true);
    if (out.found) {
      expect(out.match.id).toBe("a");
      expect(out.match).not.toHaveProperty("state");
      expect(out.match.branch).toBe("feature/x");
    }
    // the object-valued branch row never matches, and so never surfaces a branch key
    expect(out.found && out.candidates.length).toBe(1);
  });

  test("dirty metadata rows are skipped, not thrown on", () => {
    const db = seeded([
      { id: "d1", rawMetadata: "{not json" },
      { id: "d2", rawMetadata: null },
      { id: "d3", rawMetadata: "[1,2]" },
      { id: "d4", rawMetadata: '{"number":"7","repo":"acme/web"}' },
      { id: "ok", branch: "feature/x", number: 7 },
    ]);
    const out = resolveItemsByBranch(db, q);
    expect(out.found && out.match.id).toBe("ok");
    expect(resolveItemByNumber(db, { service: "github", repo: "acme/web", number: 7 }).found).toBe(
      true,
    );
  });

  test("candidate carries only the named fields", () => {
    const out = resolveItemsByBranch(
      seeded([{ id: "a", branch: "feature/x", state: "open", number: 3 }]),
      q,
    );
    expect(out.found).toBe(true);
    if (out.found) {
      const allowed = [
        "id",
        "service",
        "type",
        "title",
        "url",
        "modified_at",
        "branch",
        "number",
        "state",
      ];
      for (const k of Object.keys(out.match)) expect(allowed).toContain(k);
      expect(out.match).not.toHaveProperty("body");
      expect(out.match).not.toHaveProperty("metadata");
    }
  });
});

describe("resolveItemByNumber", () => {
  const nq = { service: "github", repo: "acme/web", number: 7 };

  test("text-stored number is never matched", () => {
    expect(resolveItemByNumber(seeded([{ id: "a", number: "7" }]), nq)).toEqual({ found: false });
    const out = resolveItemByNumber(seeded([{ id: "a", number: 7 }]), nq);
    expect(out.found && out.candidates).toHaveLength(1);
    expect(out.found && out.match.number).toBe(7);
  });

  test("number tie-break is newest then id", () => {
    const out = resolveItemByNumber(
      seeded([
        { id: "old", number: 7, modified_at: 1 },
        { id: "new", number: 7, modified_at: 5 },
      ]),
      nq,
    );
    expect(out.found && out.match.id).toBe("new");
    expect(out.found && out.candidates.length).toBe(1);
  });
});

describe("query shape", () => {
  const plan = (db: Database, sql: string, ...params: Array<string | number>): string =>
    (db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
      .map((r) => r.detail)
      .join("\n");

  test("uses the V112 indexes", () => {
    const db = seeded([]);
    expect(plan(db, BRANCH_SQL_PR, "acme/web", "b", "github", 5)).toContain("idx_item_ref_branch");
    expect(plan(db, BRANCH_SQL_CI, "acme/web", "b", "circleci", 5)).toContain(
      "idx_item_ref_branch",
    );
    expect(plan(db, BRANCH_SQL_CI_ANY_SERVICE, "acme/web", "b", 5)).toContain(
      "idx_item_ref_branch",
    );
    expect(plan(db, BRANCH_SQL_PR_ANY_SERVICE, "acme/web", "b", 5)).toContain(
      "idx_item_ref_branch",
    );
    expect(plan(db, NUMBER_SQL, "github", "acme/web", 7)).toContain("idx_item_ref_number");
  });

  test("read-only", () => {
    const db = seeded([{ id: "a", branch: "feature/x", number: 7 }]);
    const before = db.query("SELECT total_changes() AS n").get();
    resolveItemsByBranch(db, q);
    resolveItemByNumber(db, { service: "github", repo: "acme/web", number: 7 });
    expect(db.query("SELECT total_changes() AS n").get()).toEqual(before);
  });
});

describe("connector rows match the resolver's assumptions", () => {
  const num = (m: Record<string, unknown>) => {
    expect(typeof m["number"]).toBe("number");
    expect(Number.isInteger(m["number"])).toBe(true);
  };

  test("github PR rows store number as an integer", () => {
    num(
      extractPrMetadataForIndex("acme/web", { number: 12, state: "open", head: { ref: "b" } }, 1),
    );
  });
  test("gitlab PR rows store number as an integer", () => {
    num(
      gitlabMrMetadata(
        { pathWithNamespace: "acme/web", iid: 12, actionName: "opened", eventCreatedAt: undefined },
        null,
      ),
    );
  });
  test("bitbucket PR rows store number as an integer", () => {
    num(bitbucketPrMetadata("acme/web", { id: 12, state: "OPEN" }, undefined));
  });

  test("CI connectors store repo in the code host's PR form", () => {
    const gh = extractPrMetadataForIndex("acme/web", { number: 1 }, 1)["repo"];
    const gl = gitlabMrMetadata(
      { pathWithNamespace: "grp/sub/web", iid: 1, actionName: "opened", eventCreatedAt: undefined },
      null,
    )["repo"];
    expect(githubActionsRunMetadata("acme/web", { id: 1 }, 1)["repo"]).toBe(gh);
    expect(circleciPipelineMetadata("acme/web", "gh/acme/web", { number: 1 })["repo"]).toBe(gh);
    expect(gitlabPipelineMetadata("grp/sub/web", { id: 1 })["repo"]).toBe(gl);
  });
});

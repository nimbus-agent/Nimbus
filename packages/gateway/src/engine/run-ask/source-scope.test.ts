import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LocalIndex } from "../../index/local-index.ts";
import { indexCountFor, indexCountLine } from "../index-count-question.ts";
import { repositorySlugs } from "./listed-items.ts";
import { buildScopedContext } from "./local-context.ts";
import { sourceScopeFor, sourceScopeLine } from "./source-scope.ts";

let index: LocalIndex;
let db: Database;
let clock = 1_700_000_000_000;

function add(
  service: string,
  type: string,
  externalId: string,
  title: string,
  metadata: Record<string, unknown> = {},
): void {
  clock += 1000;
  db.run(
    `INSERT INTO item (id, service, type, external_id, title, modified_at, synced_at, metadata, url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      `${service}:${externalId}`,
      service,
      type,
      externalId,
      title,
      clock,
      clock,
      JSON.stringify(metadata),
      `https://${service}.example/${externalId.replace(/[#!]/, "/x/")}`,
    ],
  );
}

beforeEach(() => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  index = new LocalIndex(db);
  add("gitlab", "pr", "acme/shop!1", "Add the basket", { state: "open", draft: true });
  add("gitlab", "pr", "acme/shop!2", "Fix the open basket", { state: "merged" });
  add("gitlab", "issue", "acme/shop#3", "Basket is slow", { state: "open" });
  add("gitlab", "commit", "acme/shop@abc", "open the basket", {});
  add("github", "pr", "acme/shop#9", "Open the GitHub basket", { state: "open" });
  add("jira", "issue", "SHOP-1", "Checkout fails", {
    status: "In Review",
    status_category: "in_progress",
  });
  add("jira", "issue", "SHOP-2", "Checkout is ugly", { status: "Done", status_category: "done" });
});
afterEach(() => index.close());

async function ask(question: string, atMs?: number) {
  const scope = sourceScopeFor(db, question);
  const { context, outcome } = await buildScopedContext(index, question, scope, atMs);
  return {
    context,
    ids: (context?.explain.pool ?? []).filter((c) => c.outcome === "shown").map((c) => c.sourceId),
    note:
      scope === undefined || outcome === undefined ? undefined : sourceScopeLine(scope, outcome),
  };
}

describe("a question limited to a source", () => {
  test("the open items of one repository on GitLab, with their state and nothing from GitHub", async () => {
    const { context, ids, note } = await ask(
      "What is open in acme/shop on GitLab? Use only GitLab.",
    );
    expect(ids.slice(0, 2)).toEqual(["gitlab:acme/shop#3", "gitlab:acme/shop!1"]);
    expect(ids).not.toContain("gitlab:acme/shop!2");
    expect(ids.some((id) => id.startsWith("github:"))).toBe(false);
    expect(context?.text).toContain("open (draft)");
    expect(note).toBe("_Only GitLab items were used, because the question asks for that._");
    // The merged one was left out on purpose: it is no candidate, and nothing "more" matches.
    expect(context?.explain.pool.map((c) => c.sourceId)).not.toContain("gitlab:acme/shop!2");
    expect(context?.truncation).toMatchObject({ shown: ids.length, total: ids.length });
  });

  test("a question that is only a list runs no word search", async () => {
    const { context, ids, note } = await ask("What is open on GitLab?");
    expect(ids).toEqual(["gitlab:acme/shop#3", "gitlab:acme/shop!1"]);
    expect(context?.explain.searchTerms).toBe("");
    expect(context?.explain.primaryRetrieval.notes).toEqual([
      "No word search was run: the question asks for a list.",
    ]);
    expect(note).toBeUndefined();
  });

  test("a ticket's own word for its state reaches the model; its category decides", async () => {
    const { context, ids } = await ask("what is open in Jira");
    expect(ids).toEqual(["jira:SHOP-1"]);
    expect(context?.text).toContain("In Review");
    expect((await ask("what is closed in Jira")).ids).toEqual(["jira:SHOP-2"]);
  });

  test("a repository without a source: its open items on every forge", async () => {
    const { ids } = await ask("what is open in acme/shop?");
    expect(ids.slice(0, 3).toSorted()).toEqual([
      "github:acme/shop#9",
      "gitlab:acme/shop!1",
      "gitlab:acme/shop#3",
    ]);
  });

  test("an issue whose state was never stored is not listed as open, and says it is unknown", async () => {
    add("gitlab", "issue", "acme/shop#8", "Old basket issue");
    const { context, ids } = await ask("is the old basket open on GitLab");
    expect(ids.indexOf("gitlab:acme/shop#8")).toBeGreaterThan(1);
    expect(context?.text).toMatch(/"title":"Old basket issue"[^}]*"state":"unknown"/);
  });

  test("a file path is no repository: the source is still listed", async () => {
    const { ids } = await ask("what is open on GitLab for src/basket.ts");
    expect(ids).toContain("gitlab:acme/shop!1");
  });

  test("a list longer than the places says so", async () => {
    for (let i = 10; i < 60; i++)
      add("gitlab", "issue", `acme/shop#${i}`, `No ${i}`, { state: "open" });
    const { context } = await ask("What is open on GitLab?");
    expect(context?.truncation).toEqual({ shown: 8, total: 52, atLeast: false });
  });

  test("strict: nothing found stays nothing", async () => {
    const none = await ask("Only GitLab: checkout");
    expect(none.context).toBeUndefined();
    expect(none.note).toContain("No GitLab item matched, and no other source was used");
    const empty = await ask("Use only Bitbucket: basket");
    expect(empty.context).toBeUndefined();
    expect(empty.note).toBe(
      "_Nimbus holds nothing from Bitbucket yet, and no other source was used._",
    );
  });

  test.each(["checkout on GitLab", "checkout in Bitbucket"])(
    "preferred: %s falls back to all sources, and says so",
    async (question) => {
      const { ids, note } = await ask(question);
      expect(ids.toSorted()).toEqual(["jira:SHOP-1", "jira:SHOP-2"]);
      expect(note).toMatch(
        /^_No (GitLab|Bitbucket) item matched, so all sources were searched\._$/,
      );
    },
  );

  test("a point-in-time turn gets no list and no state of today", async () => {
    const { context } = await ask("what is open basket on GitLab", clock + 1);
    expect(context?.text).toContain('"asOf"');
    expect(context?.text).not.toContain('"state":"');
    expect(context?.explain.pool.some((c) => c.pass.kind === "listed")).toBe(false);
  });

  test("no source, no repository: nothing is limited", async () => {
    const { ids, note } = await ask("what about the basket");
    expect(ids.some((id) => id.startsWith("github:"))).toBe(true);
    expect(ids.some((id) => id.startsWith("gitlab:"))).toBe(true);
    expect(note).toBeUndefined();
  });
});

describe("repositorySlugs", () => {
  test.each([
    ["see https://gitlab.com/a/b/c/-/merge_requests/4?x=1.", ["a/b/c"]],
    ["https://github.com/Acme/Shop/pull/3", ["acme/shop"]],
    ["https://github.com/acme/shop.", ["acme/shop"]],
    ["https://example.com/", []],
    ["group/sub/app and acme/shop", ["group/sub/app", "acme/shop"]],
  ])("%s", (question, expected) => {
    expect(repositorySlugs(question)).toEqual(expected);
  });
});

describe("counts inside the limit", () => {
  const count = (q: string): string => {
    const c = indexCountFor(db, q, sourceScopeFor(db, q));
    return c === undefined ? "" : (indexCountLine(c).split(". ")[0] ?? "");
  };
  test.each([
    ["how many merge requests are in GitLab?", "**2** indexed `pr` items from GitLab"],
    ["how many open MRs on GitLab?", "**1** indexed `pr` item from GitLab known to be open"],
    ["how many issues are in Bitbucket?", "**0** indexed `issue` items from Bitbucket"],
    [
      "how many are open on GitLab?",
      "**2** indexed items (issues and pull requests) from GitLab known to be open",
    ],
    ["how many things are in Jira?", "**2** indexed items of every type from Jira"],
    ["how many open issues?", "**2** indexed `issue` items known to be open"],
  ])("%s", (question, expected) => {
    expect(count(question)).toBe(`_Counted from the index: ${expected}`);
  });

  test("Mr. Smith is no merge request", () => {
    expect(count("how many emails from Mr. Smith?")).not.toContain("`pr`");
  });
});

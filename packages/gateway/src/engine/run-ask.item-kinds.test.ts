/**
 * A question that names a kind of item gets the newest items of that kind, with their own time and,
 * only when the answer stays on the machine, their author's name.
 *
 * Found in a manual test: with 25 commits and three dependencies indexed, `ask` answered "Who
 * wrote the code and when was the last commit?" and "Which npm packages does this repository
 * depend on?" with "the provided context does not include" that. Retrieval is by the question's
 * words, and a commit holds none of them; and no context item carried an author or a date.
 */

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { insertPerson } from "../people/person-store.ts";
import { ensureFullSqlite } from "../platform/sqlite-runtime.ts";
import { mayNamePeople } from "./run-ask/conversational.ts";
import { contextDate, kindBudgets, questionItemKinds } from "./run-ask/item-kinds.ts";
import type { RunAskParams } from "./run-ask.ts";
import { buildLocalIndexedContextForTest } from "./run-ask.ts";

ensureFullSqlite();

const DAY = 86_400_000;
const BASE = Date.UTC(2026, 11, 20);
const SUBJECTS = [
  "Add the invoice export",
  "Fix rounding in totals",
  "Rename the ledger module",
  "Update the readme",
  "Speed up the importer",
];

function person(db: Database, id: string, displayName: string | null, email: string | null): void {
  insertPerson(db, {
    id,
    displayName,
    canonicalEmail: email,
    githubLogin: null,
    gitlabLogin: null,
    slackHandle: null,
    linearMemberId: null,
    jiraAccountId: null,
    notionUserId: null,
    linked: false,
    metadata: {},
  });
}

/** Five commits by one person (oldest first), three dependencies, twelve unrelated symbols. */
function seed(opts: { authorName?: string | null; issues?: number } = {}): LocalIndex {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  person(
    db,
    "p1",
    opts.authorName === undefined ? "Dana Levi" : opts.authorName,
    "dana@example.com",
  );
  SUBJECTS.forEach((subject, i) => {
    upsertIndexedItem(db, {
      service: "filesystem",
      type: "git_commit",
      externalId: `sha${String(i)}_r1`,
      title: subject,
      bodyPreview: `sha${String(i)}`,
      modifiedAt: BASE + i * DAY,
      syncedAt: BASE + 9 * DAY,
      authorId: "p1",
      metadata: { sha: `sha${String(i)}`, subject },
    });
  });
  for (const [name, version, kind] of [
    ["zod", "4.1.0", "dependency"],
    ["react", "19.2.0", "dependency"],
    ["typescript", "7.0.2", "devDependency"],
  ] as const) {
    upsertIndexedItem(db, {
      service: "filesystem",
      type: "dependency",
      externalId: `dep:r1:package.json:${name}:${kind}`,
      title: `${name}@${version}`,
      bodyPreview: kind,
      // The time of the sync, as the real writer stores it.
      modifiedAt: BASE + 9 * DAY,
      syncedAt: BASE + 9 * DAY,
      metadata: { packageName: name, version, kind },
    });
  }
  for (let i = 0; i < 12; i++) {
    upsertIndexedItem(db, {
      service: "filesystem",
      type: "code_symbol",
      externalId: `sym${String(i)}`,
      title: `function repositoryCode${String(i)}`,
      bodyPreview: "wrote the last code in the repository packages",
      modifiedAt: BASE,
      syncedAt: BASE,
      metadata: {},
    });
  }
  for (let i = 0; i < (opts.issues ?? 0); i++) {
    upsertIndexedItem(db, {
      service: "github",
      type: "issue",
      externalId: `issue${String(i)}`,
      title: `repository code review ${String(i)}`,
      // Every word the commit question is searched by, as the symbols hold them.
      bodyPreview: "who wrote the last code in the repository",
      modifiedAt: BASE,
      syncedAt: BASE,
      authorId: "p1",
      metadata: {},
    });
  }
  return new LocalIndex(db);
}

type Shown = {
  sourceId: string;
  service: string;
  indexedType: string;
  title: string;
  date?: string;
  author?: string;
};

/** The items a context's text holds, in order. */
function shownIn(text: string): Shown[] {
  const open = text.indexOf("[");
  const close = text.lastIndexOf("]");
  return JSON.parse(text.slice(open, close + 1)) as Shown[];
}

const header = (text: string): string => text.slice(0, text.indexOf("\n"));

const COMMIT_QUESTION = "Who wrote the code in this repository and when was the last commit?";
const DEPENDENCY_QUESTION = "Which npm packages does this repository depend on?";

afterEach(() => {
  delete process.env["NIMBUS_ASK_CONTEXT_ITEMS"];
});

describe("a question that names commits", () => {
  test("gets the newest commits first, each with its own time", async () => {
    const out = await buildLocalIndexedContextForTest(seed(), COMMIT_QUESTION);
    const items = shownIn(out?.text ?? "");
    expect(items.slice(0, 4).map((i) => [i.indexedType, i.title, i.date])).toEqual([
      ["git_commit", "Speed up the importer", "2026-12-24T00:00:00.000Z"],
      ["git_commit", "Update the readme", "2026-12-23T00:00:00.000Z"],
      ["git_commit", "Rename the ledger module", "2026-12-22T00:00:00.000Z"],
      ["git_commit", "Fix rounding in totals", "2026-12-21T00:00:00.000Z"],
    ]);
    // Half the context is the commits; the keyword hits keep the other half.
    expect(items).toHaveLength(8);
    expect(items.slice(4).every((i) => i.indexedType === "code_symbol")).toBe(true);
  });

  test("says in the header that the index holds more commits than are shown", async () => {
    const out = await buildLocalIndexedContextForTest(seed(), COMMIT_QUESTION);
    expect(header(out?.text ?? "")).toBe(
      "Indexed Nimbus context (the 4 newest commits are included, the index holds more):",
    );
  });

  test("names no author unless the caller says the answer stays on the machine", async () => {
    const byDefault = await buildLocalIndexedContextForTest(seed(), COMMIT_QUESTION);
    expect(shownIn(byDefault?.text ?? "").some((i) => i.author !== undefined)).toBe(false);
    expect(byDefault?.text).not.toContain("Dana");

    const local = await buildLocalIndexedContextForTest(seed(), COMMIT_QUESTION, undefined, [], {
      namePeople: true,
    });
    expect(
      shownIn(local?.text ?? "")
        .slice(0, 4)
        .map((i) => i.author),
    ).toEqual(["Dana Levi", "Dana Levi", "Dana Levi", "Dana Levi"]);
  });

  test("never gives an email in place of a name, and cleans and clips a name", async () => {
    const noName = await buildLocalIndexedContextForTest(
      seed({ authorName: null }),
      COMMIT_QUESTION,
      undefined,
      [],
      { namePeople: true },
    );
    expect(noName?.text).not.toContain("dana@example.com");
    expect(shownIn(noName?.text ?? "").some((i) => i.author !== undefined)).toBe(false);

    const long = await buildLocalIndexedContextForTest(
      seed({ authorName: `Dana\n\n  Levi ${"x".repeat(200)}` }),
      COMMIT_QUESTION,
      undefined,
      [],
      { namePeople: true },
    );
    const author = shownIn(long?.text ?? "")[0]?.author ?? "";
    expect(author).toStartWith("Dana Levi xxx");
    expect(author).toHaveLength(80);
  });

  test("builds a context from the commits alone when the question's words match nothing", async () => {
    const out = await buildLocalIndexedContextForTest(seed(), "zebra commits quokka");
    expect(shownIn(out?.text ?? "").map((i) => i.indexedType)).toEqual([
      "git_commit",
      "git_commit",
      "git_commit",
      "git_commit",
    ]);
  });

  test("shows a commit the words also found once, as a commit", async () => {
    const out = await buildLocalIndexedContextForTest(seed(), "which commit sped up the importer");
    const ids = shownIn(out?.text ?? "").map((i) => i.sourceId);
    expect(ids.filter((id) => id === "filesystem:sha4_r1")).toHaveLength(1);
    expect(ids[0]).toBe("filesystem:sha4_r1");
  });

  test("is recorded in the explain pool as its own pass, and as shown", async () => {
    const out = await buildLocalIndexedContextForTest(seed(), COMMIT_QUESTION);
    const commits = (out?.explain.pool ?? []).filter((c) => c.indexedType === "git_commit");
    expect(commits).toHaveLength(4);
    expect(commits.map((c) => [c.pass, c.outcome])).toEqual(
      Array.from({ length: 4 }, () => [{ kind: "item-kind", type: "git_commit" }, "shown"]),
    );
    // The fifth commit was read only to learn that more exist. It is not a candidate.
    expect((out?.explain.pool ?? []).some((c) => c.sourceId === "filesystem:sha0_r1")).toBe(false);
  });
});

describe("a question that names dependencies", () => {
  test("gets them, with no date: their stored time is the sync's", async () => {
    const out = await buildLocalIndexedContextForTest(seed(), DEPENDENCY_QUESTION);
    const deps = shownIn(out?.text ?? "").filter((i) => i.indexedType === "dependency");
    expect(deps.map((i) => i.title).sort()).toEqual([
      "react@19.2.0",
      "typescript@7.0.2",
      "zod@4.1.0",
    ]);
    expect(deps.some((i) => i.date !== undefined)).toBe(false);
    // All three are shown, so the header claims nothing about more.
    expect(header(out?.text ?? "")).toBe("Indexed Nimbus context:");
  });
});

describe("the budget", () => {
  test("two kinds share the half, and the header speaks only of what is shown", async () => {
    const out = await buildLocalIndexedContextForTest(
      seed(),
      "list the repository commits and dependencies",
    );
    const items = shownIn(out?.text ?? "");
    expect(items.slice(0, 4).map((i) => i.indexedType)).toEqual([
      "git_commit",
      "git_commit",
      "dependency",
      "dependency",
    ]);
    expect(items).toHaveLength(8);
    expect(header(out?.text ?? "")).toBe(
      "Indexed Nimbus context (the 2 newest commits are included, the 2 newest dependencies are " +
        "included, the index holds more):",
    );
  });

  test("the note's count holds the kind items with the matches, so a match they displaced is not hidden", async () => {
    // Twelve symbols hold the question's words and four commits were added: sixteen, eight shown.
    // Counting the matches alone would read "8 given, 12 match" here, and with five matches
    // "8 given, 5 match", which is no note at all though one match was cut.
    const out = await buildLocalIndexedContextForTest(seed(), COMMIT_QUESTION);
    expect(out?.truncation).toEqual({ shown: 8, total: 16, atLeast: false });
  });

  test("with several services the kind items are all shown, and the rest is shared as before", async () => {
    const out = await buildLocalIndexedContextForTest(seed({ issues: 6 }), COMMIT_QUESTION);
    const items = shownIn(out?.text ?? "");
    expect(items.slice(0, 4).every((i) => i.indexedType === "git_commit")).toBe(true);
    expect(items).toHaveLength(8);
    // The four left are split between the two services with keyword hits.
    const rest = items.slice(4).map((i) => i.service);
    expect(rest.filter((s) => s === "github")).toHaveLength(2);
    expect(rest.filter((s) => s === "filesystem")).toHaveLength(2);
  });

  test("a limit of 1 leaves the one place to the words, and a limit of 2 words the header for one", async () => {
    process.env["NIMBUS_ASK_CONTEXT_ITEMS"] = "1";
    const one = await buildLocalIndexedContextForTest(seed(), COMMIT_QUESTION);
    expect(shownIn(one?.text ?? "").map((i) => i.indexedType)).toEqual(["code_symbol"]);

    process.env["NIMBUS_ASK_CONTEXT_ITEMS"] = "2";
    const two = await buildLocalIndexedContextForTest(seed(), COMMIT_QUESTION);
    expect(shownIn(two?.text ?? "").map((i) => i.indexedType)).toEqual([
      "git_commit",
      "code_symbol",
    ]);
    expect(header(two?.text ?? "")).toBe(
      "Indexed Nimbus context (the newest commit is included, the index holds more):",
    );
  });

  test("splits half the limit between the kinds, the earlier ones taking the odd places", () => {
    expect(kindBudgets(1, 8)).toEqual([4]);
    expect(kindBudgets(2, 8)).toEqual([2, 2]);
    expect(kindBudgets(2, 7)).toEqual([2, 1]);
    expect(kindBudgets(2, 2)).toEqual([1, 0]);
    expect(kindBudgets(1, 1)).toEqual([0]);
    expect(kindBudgets(0, 8)).toEqual([]);
  });
});

describe("what the pass leaves alone", () => {
  test("a question that names neither kind gets neither", async () => {
    const out = await buildLocalIndexedContextForTest(seed(), "what does repositoryCode3 do");
    const types = new Set(shownIn(out?.text ?? "").map((i) => i.indexedType));
    expect(types.has("git_commit")).toBe(false);
    expect(types.has("dependency")).toBe(false);
  });

  test("the fallback to one word still runs when the words together match nothing", async () => {
    // "zebra" is nowhere, so the words together find nothing; "ledger" alone finds a commit.
    const out = await buildLocalIndexedContextForTest(seed(), "zebra ledger commits");
    expect(out?.explain.fallbackTermFired).toBe("ledger");
  });

  test("a point-in-time turn gets no kind items, no date and no author", async () => {
    const at = BASE + 30 * DAY;
    const out = await buildLocalIndexedContextForTest(seed(), "importer commits", at, [], {
      namePeople: true,
    });
    const items = shownIn(out?.text ?? "");
    // The words find the one commit about the importer; the pass would have added three more.
    expect(items.map((i) => i.title)).toEqual(["Speed up the importer"]);
    expect(items[0]?.date).toBeUndefined();
    expect(items[0]?.author).toBeUndefined();
  });

  test("a keyword hit that is a commit carries its time too; other items carry none", async () => {
    const out = await buildLocalIndexedContextForTest(seed({ issues: 2 }), "importer review");
    const items = shownIn(out?.text ?? "");
    expect(items.find((i) => i.title === "Speed up the importer")?.date).toBe(
      "2026-12-24T00:00:00.000Z",
    );
    expect(items.filter((i) => i.indexedType === "issue").some((i) => i.date !== undefined)).toBe(
      false,
    );
  });
});

describe("the words that name a kind", () => {
  test("whole words only, whatever the case", () => {
    expect(questionItemKinds("When was the last COMMIT?")).toEqual(["git_commit"]);
    expect(questionItemKinds("who committed this")).toEqual(["git_commit"]);
    expect(questionItemKinds("recommit the plan")).toEqual([]);
    expect(questionItemKinds("a noncommittal answer")).toEqual([]);
    expect(questionItemKinds("list the dependencies")).toEqual(["dependency"]);
    expect(questionItemKinds("the independent services")).toEqual([]);
  });

  test("`depend` needs a word about packages beside it", () => {
    expect(questionItemKinds(DEPENDENCY_QUESTION)).toEqual(["dependency"]);
    expect(questionItemKinds("what does the deploy depend on?")).toEqual([]);
    expect(questionItemKinds("which libraries does it depend on, and the last commits?")).toEqual([
      "git_commit",
      "dependency",
    ]);
  });
});

describe("an item's own time", () => {
  test("is given only for a pair whose writer stores it, and only when it is a real time", () => {
    expect(contextDate("filesystem", "git_commit", BASE)).toBe("2026-12-20T00:00:00.000Z");
    expect(contextDate("filesystem", "dependency", BASE)).toBeUndefined();
    expect(contextDate("github", "git_commit", BASE)).toBeUndefined();
    expect(contextDate("discord", "message", BASE)).toBeUndefined();
    expect(contextDate("filesystem", "git_commit", 0)).toBeUndefined();
    expect(contextDate("filesystem", "git_commit", undefined)).toBeUndefined();
    expect(contextDate("filesystem", "git_commit", Number.NaN)).toBeUndefined();
  });
});

describe("whether a person may be named", () => {
  const router = (onlyLocal: boolean, airGap: boolean) =>
    ({
      answersOnlyLocally: () => Promise.resolve(onlyLocal),
      enforcesAirGap: () => airGap,
      // The local router is preferred throughout: what is tested is where the answer can go.
      prefersLocal: () => true,
    }) as unknown as NonNullable<RunAskParams["llmRouter"]>;
  const params = (over: Partial<RunAskParams>): RunAskParams => over as RunAskParams;
  const agent = {} as NonNullable<RunAskParams["conversationalAgent"]>;

  test("yes when every route is local and no agent can take over", async () => {
    expect(await mayNamePeople(params({ llmRouter: router(true, false) }))).toBe(true);
    // An agent is configured, but air-gap refuses the fallback to it.
    expect(
      await mayNamePeople(params({ llmRouter: router(true, true), conversationalAgent: agent })),
    ).toBe(true);
  });

  test("no when a remote route is eligible, or when the agent can take over a failed local turn", async () => {
    expect(await mayNamePeople(params({ llmRouter: router(false, false) }))).toBe(false);
    expect(await mayNamePeople(params({ llmRouter: router(false, true) }))).toBe(false);
    expect(
      await mayNamePeople(params({ llmRouter: router(true, false), conversationalAgent: agent })),
    ).toBe(false);
  });

  test("no when there is no router, or one that cannot say", async () => {
    expect(await mayNamePeople(params({}))).toBe(false);
    const mute = {} as unknown as NonNullable<RunAskParams["llmRouter"]>;
    expect(await mayNamePeople(params({ llmRouter: mute }))).toBe(false);
    const throws = {
      answersOnlyLocally: () => Promise.reject(new Error("no route table")),
      enforcesAirGap: () => true,
      prefersLocal: () => true,
    } as unknown as NonNullable<RunAskParams["llmRouter"]>;
    expect(await mayNamePeople(params({ llmRouter: throws }))).toBe(false);
  });
});

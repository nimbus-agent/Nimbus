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
import { gatewayZone } from "../util/zoned-time.ts";
import { contextTruncationLine } from "./context-truncation-disclosure.ts";
import { gatherKindContext, NO_KIND_CONTEXT } from "./run-ask/item-kinds.ts";
import { contextTime } from "./run-ask/item-times.ts";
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
  times?: Record<string, string>;
  author?: string;
};

/** The items a context's text holds, in order. */
function shownIn(text: string): Shown[] {
  const open = text.indexOf("[");
  const close = text.lastIndexOf("]");
  return JSON.parse(text.slice(open, close + 1)) as Shown[];
}

/** The time of the commit `n` days after the first, as the context writes it. */
const at = (n: number): string => contextTime(BASE + n * DAY, gatewayZone()) ?? "";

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
    expect(items.slice(0, 4).map((i) => [i.indexedType, i.title, i.times?.["committed"]])).toEqual([
      ["git_commit", "Speed up the importer", at(4)],
      ["git_commit", "Update the readme", at(3)],
      ["git_commit", "Rename the ledger module", at(2)],
      ["git_commit", "Fix rounding in totals", at(1)],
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

    for (const [typed, given] of [
      ["dana@example.com", undefined],
      ["Dana Levi <dana@example.com>", "Dana Levi"],
    ] as const) {
      const out = await buildLocalIndexedContextForTest(
        seed({ authorName: typed }),
        COMMIT_QUESTION,
        undefined,
        [],
        { namePeople: true },
      );
      expect(shownIn(out?.text ?? "")[0]?.author).toBe(given);
      expect(out?.text).not.toContain("@example.com");
    }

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

  test("a commit the words also found has no score in the explain pool, like the others", async () => {
    const out = await buildLocalIndexedContextForTest(seed(), "which commit sped up the importer");
    const commits = (out?.explain.pool ?? []).filter((c) => c.pass.kind === "item-kind");
    expect(commits.map((c) => c.title)).toEqual([...SUBJECTS].reverse().slice(0, 4));
    expect(commits.some((c) => c.score !== undefined)).toBe(false);
  });

  test("reads only the sources the question is limited to", async () => {
    const elsewhere = await buildLocalIndexedContextForTest(
      seed({ issues: 2 }),
      COMMIT_QUESTION,
      undefined,
      [],
      { services: ["github"] },
    );
    expect(new Set(shownIn(elsewhere?.text ?? "").map((i) => i.service))).toEqual(
      new Set(["github"]),
    );
    expect(elsewhere?.truncation.kindShare).toBeUndefined();
    // No source at all is not "every source".
    const none = gatherKindContext(seed(), COMMIT_QUESTION, 8, { namePeople: true, services: [] });
    expect(none).toEqual(NO_KIND_CONTEXT);
  });

  test("is recorded in the explain pool as its own pass, and as shown", async () => {
    const out = await buildLocalIndexedContextForTest(seed(), COMMIT_QUESTION);
    const commits = (out?.explain.pool ?? []).filter((c) => c.indexedType === "git_commit");
    expect(commits).toHaveLength(4);
    expect(commits.map((c) => [c.pass, c.outcome])).toEqual(
      Array.from({ length: 4 }, () => [{ kind: "item-kind", type: "git_commit" }, "shown"]),
    );
    // The fifth commit is only counted, never read, so it is not a candidate.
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
    expect(deps.some((i) => i.times !== undefined)).toBe(false);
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
      "Indexed Nimbus context (the 2 newest commits are included, 2 dependencies are " +
        "included, the index holds more):",
    );
  });

  test("the note's count holds the kind items with the matches, so a match they displaced is not hidden", async () => {
    // Twelve symbols hold the question's words and the index holds five commits: seventeen, eight
    // shown. Counting the words alone would read "8 given, 12 match" here, and with five matches
    // "8 given, 5 match", which is no note at all though one match was cut.
    const out = await buildLocalIndexedContextForTest(seed(), COMMIT_QUESTION);
    // Matches were cut as well as a commit, so the note gives the totals and not the commits' share.
    expect(out?.truncation).toEqual({ shown: 8, total: 17, atLeast: false });
  });

  test("a commit the words also found is counted once, shown or not", async () => {
    // "add", "fix", ... : the primary search finds commits past the shown slice too.
    const index = seed();
    for (let i = 0; i < 20; i++) {
      upsertIndexedItem(index.getDatabase(), {
        service: "filesystem",
        type: "git_commit",
        externalId: `more${String(i)}_r1`,
        title: `zebra change ${String(i)}`,
        bodyPreview: "",
        modifiedAt: BASE - i * DAY,
        syncedAt: BASE,
        metadata: {},
      });
    }
    const out = await buildLocalIndexedContextForTest(index, "zebra change in commits");
    expect(out?.truncation.total).toBe(25);
  });

  test("the note under the answer appears when only commits were left out", async () => {
    const out = await buildLocalIndexedContextForTest(seed(), "zebra commits quokka");
    expect(out?.truncation).toMatchObject({ shown: 4, total: 5 });
    expect(
      contextTruncationLine(out?.truncation ?? { shown: 0, total: 0, atLeast: false }),
    ).toStartWith("_Note: this answer was given 4 of the 5 indexed commits. Any list above");
    // Under vector ranking the neighbours given can outnumber what matches: the share still says it.
    expect(
      contextTruncationLine({
        shown: 8,
        total: 5,
        atLeast: true,
        kindShare: "4 of the 5 indexed commits",
      }),
    ).toStartWith("_Note: this answer was given 4 of the 5 indexed commits. Any list above");
    expect(contextTruncationLine({ shown: 8, total: 5, atLeast: true })).toBeUndefined();
  });

  test("a commit the words brought in beside the newest is counted as given", async () => {
    // Four newest by kind, and the oldest by its title: all five are there, so nothing is said.
    const all = await buildLocalIndexedContextForTest(seed(), "invoice export commits");
    const shown = shownIn(all?.text ?? "").filter((i) => i.indexedType === "git_commit");
    expect(shown).toHaveLength(5);
    expect(header(all?.text ?? "")).toBe("Indexed Nimbus context:");
    expect(all?.truncation.kindShare).toBeUndefined();

    const index = seed();
    for (let i = 0; i < 5; i++) {
      upsertIndexedItem(index.getDatabase(), {
        service: "filesystem",
        type: "git_commit",
        externalId: `old${String(i)}_r1`,
        title: `Chore ${String(i)}`,
        bodyPreview: "",
        modifiedAt: BASE - (i + 1) * DAY,
        syncedAt: BASE,
        metadata: {},
      });
    }
    const some = await buildLocalIndexedContextForTest(index, "invoice export commits");
    expect(header(some?.text ?? "")).toBe(
      "Indexed Nimbus context (5 commits are included, the 4 newest commits among them, the index holds more):",
    );
    expect(some?.truncation.kindShare).toBe("5 of the 10 indexed commits");
  });

  test("a commit whose stored time is no date is given without one", async () => {
    const index = seed();
    upsertIndexedItem(index.getDatabase(), {
      service: "filesystem",
      type: "git_commit",
      externalId: "far_r1",
      title: "From the far future",
      bodyPreview: "",
      modifiedAt: 9e15,
      syncedAt: BASE,
      metadata: {},
    });
    const out = await buildLocalIndexedContextForTest(index, COMMIT_QUESTION);
    const first = shownIn(out?.text ?? "")[0];
    expect(first?.title).toBe("From the far future");
    expect(first?.times).toBeUndefined();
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
    expect(items[0]?.times).toBeUndefined();
    expect(items[0]?.author).toBeUndefined();
  });

  test("a keyword hit that is a commit carries its time too; other items carry none", async () => {
    const out = await buildLocalIndexedContextForTest(seed({ issues: 2 }), "importer review");
    const items = shownIn(out?.text ?? "");
    expect(items.find((i) => i.title === "Speed up the importer")?.times).toEqual({
      committed: at(4),
    });
    expect(items.filter((i) => i.indexedType === "issue").some((i) => i.times !== undefined)).toBe(
      false,
    );
  });
});

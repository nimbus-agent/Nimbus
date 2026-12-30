import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import { replaceWorkSnapshotRows } from "../../index/work-snapshot-store.ts";
import { resolvePersonForSync } from "../../people/linker.ts";
import { askedTicketsOf, assigneeAnswer } from "./assignee-list.ts";
import { withAssignees } from "./assignees.ts";
import { buildLocalIndexedContext } from "./local-context.ts";

const NOW = Date.UTC(2026, 11, 30, 12);
const clock = { nowMs: NOW, zone: "UTC" };
const ITEMS_ENV = "NIMBUS_ASK_CONTEXT_ITEMS";
const ownItems = process.env[ITEMS_ENV];

let db: Database;
let index: LocalIndex;

function ticket(
  service: string,
  key: string,
  category: string,
  assignees: readonly string[] | undefined,
  changedAt = NOW,
): void {
  upsertIndexedItem(db, {
    service,
    type: "issue",
    externalId: key,
    title: `Title of ${key}`,
    modifiedAt: changedAt,
    syncedAt: NOW + 1,
    metadata: {
      status: category,
      status_category: category,
      ...(assignees === undefined ? {} : { assignee_ids: assignees }),
    },
  });
}

const known = (hints: Parameters<typeof resolvePersonForSync>[1]) =>
  resolvePersonForSync(db, hints);

beforeEach(() => {
  delete process.env[ITEMS_ENV];
  db = openMigratedMemoryDb();
  index = new LocalIndex(db);
  known({ jiraAccountId: "j-dana", displayName: "Dana Levi", canonicalEmail: "d@x.example" });
  known({ linearMemberId: "l-dana", displayName: "Dana Levi", canonicalEmail: "d@x.example" });
  known({ jiraAccountId: "j-sally", displayName: "Sally Stone" });
  known({ jiraAccountId: "j-hidden" });
  known({ githubLogin: "kim", displayName: "Kim Park" });
  ticket("jira", "S-1", "todo", ["j-dana"], NOW - 2);
  ticket("jira", "S-2", "in_progress", ["j-dana"], NOW - 1);
  ticket("jira", "S-3", "done", ["j-dana"]);
  ticket("jira", "S-4", "todo", ["j-sally"]);
  ticket("jira", "S-5", "todo", []);
  ticket("jira", "S-6", "todo", undefined);
  ticket("jira", "S-7", "todo", ["j-hidden"]);
  ticket("linear", "ENG-1", "todo", ["l-dana"], NOW - 3);
  ticket("monday", "77", "todo", ["9"]);
});
afterEach(() => {
  index.close();
  if (ownItems !== undefined) process.env[ITEMS_ENV] = ownItems;
});

function answer(question: string) {
  const asked = askedTicketsOf(index, question);
  return asked === undefined ? undefined : assigneeAnswer(index, asked, clock);
}
const ids = (question: string) => answer(question)?.context?.given.map((i) => i.externalId);

describe("the tickets of a person", () => {
  test("open ones unless another state is asked for, last changed first", () => {
    expect(ids("Which Jira tickets are assigned to Dana?")).toEqual(["S-2", "S-1"]);
    expect(ids("Which in progress Jira tickets are assigned to dana levi?")).toEqual(["S-2"]);
    expect(ids("Which closed Jira tickets are assigned to Dana?")).toEqual(["S-3"]);
    expect(ids("Which open or closed Jira tickets are assigned to Dana?")).toHaveLength(3);
    expect(ids("Which Jira and Linear tickets are assigned to Dana?")).toHaveLength(3);
  });

  test("the line says whose, how many and what is not known; the model is given the name, not the line", () => {
    const got = answer("Which Jira tickets are assigned to Dana?");
    expect(got?.line).toBe(
      "_2 indexed open Jira tickets are assigned to Dana Levi, as of the last sync. For 1 more ticket the index does not say who has it; `nimbus index rebody` can add that._",
    );
    expect(got?.context?.text).toContain('"assignee":"Dana Levi"');
    expect(got?.context?.text).toContain("all of them count as open, those in progress too");
    expect(got?.context?.text).not.toContain("rebody");
    expect(got?.context?.text).not.toContain("j-dana");
  });

  test("more than fit: the number is that of all", () => {
    process.env[ITEMS_ENV] = "1";
    const got = answer("Which Jira tickets are assigned to Dana?");
    expect(got?.context?.truncation).toEqual({ shown: 1, total: 2, atLeast: false });
  });

  test("whole words only, and only people with an account there", () => {
    for (const name of ["Al", "Sall", "Kim", "j-hidden", "d@x.example"]) {
      const got = answer(`Which Jira tickets are assigned to ${name}?`);
      expect(got?.context, name).toBeUndefined();
      expect(got?.line, name).toContain("Nimbus knows nobody called");
    }
  });

  test("two of that name: nobody is guessed, and a full name decides", () => {
    known({ jiraAccountId: "j-dana2", displayName: "Dana Levi Cohen" });
    ticket("jira", "S-9", "todo", ["j-dana2"]);
    const both = answer("Which Jira tickets are assigned to Dana?");
    expect(both?.context).toBeUndefined();
    expect(both?.line).toContain('"Dana" fits 2 people in Jira: ');
    expect(both?.line).toContain("Dana Levi Cohen");
    expect(ids("Which Jira tickets are assigned to Dana Levi?")).toEqual(["S-2", "S-1"]);
    for (let i = 0; i < 5; i += 1) known({ jiraAccountId: `n${i}`, displayName: `Dana N${i}` });
    expect(answer("Which Jira tickets are assigned to Dana?")?.line).toContain(" and 2 more.");
  });

  test("nothing in that state, several people, and a tracker without names", () => {
    const none = answer("Which closed Jira tickets are assigned to Sally?");
    expect(none).toMatchObject({ context: undefined });
    expect(none?.line).toBe(
      "_0 indexed closed Jira tickets are assigned to Sally Stone, as of the last sync._",
    );
    expect(answer("Which Jira tickets are assigned to Dana and Sally?")?.line).toContain(
      "one person at a time",
    );
    expect(answer("Which tickets in Monday.com are assigned to Dana?")?.line).toContain(
      "does not store the names",
    );
  });
});

test("nobody's tickets: only those the tracker said nobody has", () => {
  expect(ids("Which Jira tickets are unassigned?")).toEqual(["S-5"]);
  expect(answer("Which Jira tickets are unassigned?")?.line).toContain(
    "1 indexed open Jira ticket is assigned to nobody",
  );
});

describe("my tickets", () => {
  const mine = (service: string, keys: string[]) =>
    replaceWorkSnapshotRows(db, service, "assigned", keys, NOW);

  test("by the id the tracker's own answer shares, closed ones too, and not one given away since", () => {
    mine("jira", ["S-1", "S-2", "S-4", "S-6"]);
    expect(ids("Which Jira tickets are assigned to me?")?.sort()).toEqual(["S-1", "S-2", "S-6"]);
    expect(ids("Which closed Jira tickets are assigned to me?")).toEqual(["S-3"]);
  });

  test("without one id that stands out, exactly what the tracker named", () => {
    mine("jira", ["S-1", "S-4"]);
    expect(ids("Which Jira tickets are assigned to me?")?.sort()).toEqual(["S-1", "S-4"]);
  });

  test("monday.com, and a tracker that named none", () => {
    mine("monday", ["77"]);
    expect(ids("Which tickets in Monday.com are assigned to me?")).toEqual(["77"]);
    expect(answer("Which Linear tickets are assigned to me?")?.context).toBeUndefined();
  });
});

test("left to the word search: one named ticket, another source, a source without tickets", () => {
  expect(answer("Is the Jira ticket S-1 assigned to Dana?")).toBeUndefined();
  expect(answer("Which GitHub issues are assigned to Dana?")).toBeUndefined();
  db.run("DELETE FROM item WHERE service = 'linear'");
  expect(answer("Which Linear tickets are assigned to Dana?")).toBeUndefined();
});

describe("who has a ticket, in the context", () => {
  const context = async (question: string, namePeople: boolean, atMs?: number) =>
    (await buildLocalIndexedContext(index, question, atMs, undefined, { namePeople }))?.text ?? "";

  test("the name, nobody, a hidden name, and nothing when unknown", () => {
    const item = (key: string) => ({ sourceId: `jira:${key}`, service: "jira" }) as never;
    const items = withAssignees(db, ["S-1", "S-5", "S-6", "S-7", "gone"].map(item)) as Array<{
      assignee?: string;
    }>;
    expect(items.map((i) => i.assignee)).toEqual([
      "Dana Levi",
      "nobody",
      undefined,
      "assigned, but Nimbus does not know the name",
      undefined,
    ]);
  });

  test("only where people may be named, and not of another time", async () => {
    expect(await context("Who works on S-1?", true)).toContain('"assignee":"Dana Levi"');
    const unnamed = await context("Who works on S-1?", false);
    expect(unnamed).toContain("Title of S-1");
    expect(unnamed).not.toContain("assignee");
    expect(await context("Who works on S-1?", true, NOW + 10)).not.toContain("assignee");
  });

  test("an address or an id stored as a name is not given", () => {
    db.run("UPDATE person SET display_name = 'j-dana' WHERE jira_account_id = 'j-dana'");
    db.run("UPDATE person SET display_name = 's@x.example' WHERE jira_account_id = 'j-sally'");
    const item = (key: string) => ({ sourceId: `jira:${key}`, service: "jira" }) as never;
    for (const got of withAssignees(db, ["S-1", "S-4"].map(item)) as Array<{ assignee?: string }>) {
      expect(got.assignee).toBe("assigned, but Nimbus does not know the name");
    }
  });
});

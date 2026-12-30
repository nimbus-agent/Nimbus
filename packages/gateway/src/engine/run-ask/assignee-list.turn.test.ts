import { afterEach, beforeEach, expect, test } from "bun:test";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { LocalIndex } from "../../index/local-index.ts";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import { resolvePersonForSync } from "../../people/linker.ts";
import type { RunAskParams } from "../run-ask.ts";
import { retrieveForTurn } from "./conversational.ts";
import type { ExplainPartial } from "./explain.ts";

let index: LocalIndex;

beforeEach(() => {
  const db = openMigratedMemoryDb();
  index = new LocalIndex(db);
  resolvePersonForSync(db, { jiraAccountId: "j-dana", displayName: "Dana Levi" });
  for (const [key, ids] of [
    ["S-1", ["j-dana"]],
    ["S-2", ["j-kim"]],
  ] as const) {
    upsertIndexedItem(db, {
      service: "jira",
      type: "issue",
      externalId: key,
      title: `Title of ${key}`,
      modifiedAt: 1,
      syncedAt: 2,
      metadata: { status_category: "todo", assignee_ids: ids },
    });
  }
});
afterEach(() => {
  index.close();
});

type Turn = { owner?: boolean; onlyLocal?: boolean; atMs?: number };
const QUESTION = "Which open Jira tickets are assigned to Dana?";

async function turn({ owner = true, onlyLocal = true, atMs }: Turn, input = QUESTION) {
  const got = await retrieveForTurn(
    {
      localIndex: index,
      input,
      paths: {},
      ...(owner ? { offerConnectorWriteTools: true } : {}),
      llmRouter: {
        prefersLocal: () => true,
        enforcesAirGap: () => true,
        answersOnlyLocally: async () => onlyLocal,
      },
    } as unknown as RunAskParams,
    atMs,
    [],
    {} as ExplainPartial,
  );
  return { ...got, all: JSON.stringify([got.localContext, got.sourceScopeLine, got.countLine]) };
}

test("the owner, answered on this computer, gets the person's tickets and the line, no index count", async () => {
  const got = await turn({}, "How many open Jira tickets are assigned to Dana?");
  expect(got.localContext?.given.map((i) => i.externalId)).toEqual(["S-1"]);
  expect(got.sourceScopeLine).toBe(
    "_1 indexed open Jira ticket is assigned to Dana Levi, as of the last sync._",
  );
  expect(got.countLine).toBeUndefined();
  expect(got.localContext?.text).not.toContain("as of the last sync");
});

test.each<[string, Turn]>([
  ["a remote model may answer", { onlyLocal: false }],
  ["the question came from another program, HTTP or a chat", { owner: false }],
  ["the question is about another time", { atMs: Date.now() + 1000 }],
])("no name, no filter and no line about people when %s", async (_when, how) => {
  const got = await turn(how);
  expect(got.all).not.toContain("Levi");
  expect(got.all).not.toContain("assignee");
  expect(got.all).not.toContain("j-dana");
  expect(got.all).not.toContain("assigned to");
});

test("a strict limit on one source is kept, whatever other source the question names", async () => {
  upsertIndexedItem(index.getDatabase(), {
    service: "linear",
    type: "issue",
    externalId: "L-1",
    title: "Title of L-1",
    modifiedAt: 1,
    syncedAt: 2,
    metadata: { status_category: "todo", assignee_ids: [] },
  });
  const limited = await turn({}, "Use only Jira: which Linear tickets are unassigned?");
  expect(limited.all).not.toContain("L-1");
  expect(limited.all).not.toContain("Linear ticket is assigned");
  const kept = await turn({}, "Use only Jira: which tickets are assigned to Dana?");
  expect(kept.localContext?.given.map((i) => i.externalId)).toEqual(["S-1"]);
});

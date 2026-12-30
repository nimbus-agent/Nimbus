import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { resolvePersonForSync } from "../people/linker.ts";
import { getPersonById } from "../people/person-store.ts";
import type { PersonSyncHints } from "../people/person-types.ts";
import { ISSUE_FIELDS } from "./linear-sync/queries.ts";
import { resolveTicketPerson, type TicketUserShape, ticketAssigneeIds } from "./ticket-people.ts";

const JIRA: TicketUserShape = {
  account: "jiraAccountId",
  id: "accountId",
  email: "emailAddress",
  name: "displayName",
};
const LINEAR: TicketUserShape = {
  account: "linearMemberId",
  id: "id",
  email: "email",
  name: "name",
};

let db: Database;
beforeEach(() => {
  db = openMigratedMemoryDb();
});
afterEach(() => {
  db.close();
});
const ctx = { resolvePerson: (hints: PersonSyncHints) => resolvePersonForSync(db, hints) };
const people = () => db.query("SELECT COUNT(*) AS n FROM person").get() as { n: number };

describe("ticketAssigneeIds", () => {
  test("somebody, nobody, and what says neither", () => {
    expect(ticketAssigneeIds(ctx, { accountId: "a1", displayName: "Dana" }, JIRA)).toEqual(["a1"]);
    expect(ticketAssigneeIds(ctx, null, JIRA)).toEqual([]);
    for (const unknown of [undefined, {}, { accountId: "" }, { displayName: "Dana" }, "Dana"]) {
      expect(ticketAssigneeIds(ctx, unknown, JIRA)).toBeUndefined();
    }
    expect(people()).toEqual({ n: 1 });
  });

  test("a Linear assignee known from Jira by the address is one person", () => {
    const user = { accountId: "a1", emailAddress: "dana@example.com", displayName: "Dana" };
    const jira = resolveTicketPerson(ctx, user, JIRA) ?? "";
    ticketAssigneeIds(ctx, { id: "l1", email: "dana@example.com", name: "Dana" }, LINEAR);
    expect(people()).toEqual({ n: 1 });
    expect(getPersonById(db, jira)).toMatchObject({ jiraAccountId: "a1", linearMemberId: "l1" });
  });
});

describe("a name the tracker hides (B185)", () => {
  test("does not replace a known one, and neither the id nor the address becomes one", () => {
    const id = resolveTicketPerson(ctx, { accountId: "a1", displayName: "Dana" }, JIRA) ?? "";
    resolveTicketPerson(ctx, { accountId: "a1" }, JIRA);
    ticketAssigneeIds(ctx, { accountId: "a1", displayName: " " }, JIRA);
    expect(getPersonById(db, id)?.displayName).toBe("Dana");
    const hidden = { id: "l2", email: "kim@example.com" };
    expect(
      getPersonById(db, resolveTicketPerson(ctx, hidden, LINEAR) ?? "")?.displayName,
    ).toBeNull();
    expect(
      getPersonById(db, resolveTicketPerson(ctx, { accountId: "a3" }, JIRA) ?? "")?.displayName,
    ).toBeNull();
  });

  test("a name that arrives later is stored", () => {
    const id = resolveTicketPerson(ctx, { accountId: "a1" }, JIRA) ?? "";
    resolveTicketPerson(ctx, { accountId: "a1", displayName: "Dana" }, JIRA);
    expect(getPersonById(db, id)?.displayName).toBe("Dana");
  });

  test("no user, or one with neither id nor address, is no person", () => {
    expect(resolveTicketPerson(ctx, undefined, JIRA)).toBeNull();
    expect(resolveTicketPerson(ctx, { displayName: "Dana" }, JIRA)).toBeNull();
  });
});

test("the Linear query asks for the assignee with the address, as for the creator", () => {
  expect(ISSUE_FIELDS.replace(/\s+/g, " ")).toContain("assignee { id name email }");
});

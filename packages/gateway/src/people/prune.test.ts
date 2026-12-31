import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { upsertIndexedItemForSync } from "../index/item-store.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { eraseServiceRows } from "../index/service-erasure.ts";
import { resolvePersonForSync } from "./linker.ts";
import { getPersonById, updatePersonHandles } from "./person-store.ts";
import { countPeopleOfServiceOnly, prunePeopleAfterServiceRemoval } from "./prune.ts";

/** The account by which each service's sync names people. */
const ACCOUNT_OF_SERVICE = [
  ["github", "githubLogin"],
  ["gitlab", "gitlabLogin"],
  ["slack", "slackHandle"],
  ["linear", "linearMemberId"],
  ["jira", "jiraAccountId"],
  ["confluence", "jiraAccountId"],
  ["notion", "notionUserId"],
  ["bitbucket", "bitbucketUuid"],
  ["teams", "microsoftUserId"],
  ["discord", "discordUserId"],
  ["monday", "mondayUserId"],
  ["azure_devops", "azureDevopsId"],
] as const;
const ACCOUNTS = [...new Set(ACCOUNT_OF_SERVICE.map(([, field]) => field))];

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});
function db(): Database {
  const d = openMigratedMemoryDb();
  dbs.push(d);
  return d;
}

function indexItemOf(d: Database, service: string, type: string, authorId: string | null): void {
  upsertIndexedItemForSync(
    { db: d, depth: "full" },
    { service, type, externalId: "1", title: "One", modifiedAt: 1, syncedAt: 1, authorId },
  );
}

/** Ada, who wrote a mail and has every account. */
function adaWithEveryAccount(d: Database): string {
  const id = resolvePersonForSync(d, { canonicalEmail: "ada@example.com" }) ?? "";
  updatePersonHandles(d, id, Object.fromEntries(ACCOUNTS.map((field) => [field, "ada"])));
  indexItemOf(d, "gmail", "email", id);
  return id;
}

const accountsLeft = (d: Database, id: string): string[] => {
  const person = getPersonById(d, id);
  return ACCOUNTS.filter((field) => person?.[field] === "ada");
};

describe("the accounts of someone who stays when a service goes", () => {
  test.each(ACCOUNT_OF_SERVICE)("without %s, only the %s goes", (service, account) => {
    const d = db();
    const ada = adaWithEveryAccount(d);
    eraseServiceRows(d, service);
    expect(accountsLeft(d, ada)).toEqual(ACCOUNTS.filter((field) => field !== account));
  });

  test("a service that names people by their address takes no account", () => {
    const d = db();
    const ada = adaWithEveryAccount(d);
    indexItemOf(d, "outlook", "email", ada);
    eraseServiceRows(d, "outlook");
    expect(accountsLeft(d, ada)).toEqual(ACCOUNTS);
  });

  test("Jira and Confluence share one account, which stays while either names the person", () => {
    const d = db();
    const hints = { jiraAccountId: "ada", displayName: "Ada" };
    const ada = resolvePersonForSync(d, { ...hints, canonicalEmail: "ada@example.com" }) ?? "";
    const onlyInJira = resolvePersonForSync(d, {
      jiraAccountId: "kim",
      canonicalEmail: "k@x.example",
    });
    indexItemOf(d, "jira", "issue", ada);
    indexItemOf(d, "confluence", "page", ada);
    indexItemOf(d, "gmail", "email", onlyInJira);
    eraseServiceRows(d, "jira");
    expect(resolvePersonForSync(d, hints)).toBe(ada);
    expect(getPersonById(d, onlyInJira ?? "")).toMatchObject({ jiraAccountId: null });
    indexItemOf(d, "gmail", "email", ada);
    eraseServiceRows(d, "confluence");
    expect(getPersonById(d, ada)).toMatchObject({ jiraAccountId: null, displayName: "Ada" });
  });

  test("an assignee of a Jira ticket who wrote nothing stays when Confluence goes, and goes with Jira", () => {
    const d = db();
    const dana = resolvePersonForSync(d, { jiraAccountId: "dana", displayName: "Dana" }) ?? "";
    const other = resolvePersonForSync(d, { jiraAccountId: "sam", displayName: "Sam" }) ?? "";
    const row = { service: "jira", type: "issue", title: "T", modifiedAt: 1, syncedAt: 1 };
    const put = (externalId: string, metadata: Record<string, unknown>) =>
      upsertIndexedItemForSync({ db: d, depth: "full" }, { ...row, externalId, metadata });
    put("S-1", { assignee_ids: ["dana"] });
    put("S-2", { assignee_ids: [] });
    put("S-3", {});
    expect(countPeopleOfServiceOnly(d, "confluence")).toBe(1);
    eraseServiceRows(d, "confluence");
    expect(getPersonById(d, dana)).toMatchObject({ jiraAccountId: "dana", displayName: "Dana" });
    expect(getPersonById(d, other)).toBeNull();
    eraseServiceRows(d, "jira");
    expect(getPersonById(d, dana)).toBeNull();
  });
});

describe("the people who go with a service", () => {
  test("whoever no item names goes, and an item without an author holds nobody", () => {
    const d = db();
    const ada = adaWithEveryAccount(d);
    const nobody = resolvePersonForSync(d, { githubLogin: "gone" }) ?? "";
    indexItemOf(d, "outlook", "email", null);
    prunePeopleAfterServiceRemoval(d, "github");
    expect(getPersonById(d, nobody)).toBeNull();
    expect(getPersonById(d, ada)).not.toBeNull();
  });

  test.each(ACCOUNT_OF_SERVICE)(
    "whoever has an account at %s stays when another service goes, though no item names them",
    (service, account) => {
      const d = db();
      const kim = resolvePersonForSync(d, { [account]: "kim" }) ?? "";
      expect(countPeopleOfServiceOnly(d, "outlook")).toBe(0);
      prunePeopleAfterServiceRemoval(d, "outlook");
      expect(getPersonById(d, kim)).not.toBeNull();
      expect(countPeopleOfServiceOnly(d, service)).toBe(1);
      prunePeopleAfterServiceRemoval(d, service);
      expect(getPersonById(d, kim)).toBeNull();
    },
  );

  test("whoever nothing names and no account is known of goes with any service", () => {
    const d = db();
    const ada = adaWithEveryAccount(d);
    const nobody = resolvePersonForSync(d, { canonicalEmail: "gone@example.com" }) ?? "";
    expect(countPeopleOfServiceOnly(d, "made-up-service")).toBe(1);
    prunePeopleAfterServiceRemoval(d, "made-up-service");
    expect(getPersonById(d, nobody)).toBeNull();
    expect(accountsLeft(d, ada)).toEqual(ACCOUNTS);
  });
});

import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { resolvePersonForSync } from "./linker.ts";
import { NIMBUS_PERSON_NAMESPACE_UUID, uuidV5 } from "./person-id.ts";
import { getPersonById, updatePersonHandles } from "./person-store.ts";
import type { PersonSyncHints } from "./person-types.ts";

/** Each account handle, the namespace its person id is derived under, in precedence order. */
const HANDLES = [
  ["githubLogin", "github"],
  ["gitlabLogin", "gitlab"],
  ["slackHandle", "slack"],
  ["linearMemberId", "linear"],
  ["jiraAccountId", "jira"],
  ["notionUserId", "notion"],
  ["bitbucketUuid", "bitbucket"],
  ["microsoftUserId", "microsoft"],
  ["discordUserId", "discord"],
  ["mondayUserId", "monday"],
  ["azureDevopsId", "azure_devops"],
] as const;

/** Ids that say nothing to a reader do not become a name. */
const OPAQUE: ReadonlySet<string> = new Set([
  "linearMemberId",
  "jiraAccountId",
  "mondayUserId",
  "azureDevopsId",
]);

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});
function db(): Database {
  const d = openMigratedMemoryDb();
  dbs.push(d);
  return d;
}

function resolved(d: Database, hints: PersonSyncHints) {
  const id = resolvePersonForSync(d, hints);
  return id === null ? null : getPersonById(d, id);
}

describe("a person known only by an account handle", () => {
  test.each(HANDLES)("%s alone creates an unlinked row holding only it", (field, source) => {
    const person = resolved(db(), { [field]: "  ada  " });
    expect(person?.id).toBe(uuidV5(`${source}:ada`, NIMBUS_PERSON_NAMESPACE_UUID));
    expect(person?.displayName).toBe(OPAQUE.has(field) ? null : "ada");
    expect(person?.canonicalEmail).toBeNull();
    expect(person?.linked).toBe(false);
    expect(person?.metadata).toEqual({});
    for (const [other] of HANDLES) {
      expect(person?.[other], other).toBe(other === field ? "ada" : null);
    }
  });

  test("the handle listed first wins when two are given, and the other is not stored", () => {
    for (const [i, [second]] of HANDLES.entries()) {
      const earlier = HANDLES[i - 1];
      if (earlier === undefined) continue;
      const [first, firstSource] = earlier;
      const person = resolved(db(), { [first]: "a", [second]: "b", displayName: "Ada" });
      expect(person?.id, first).toBe(uuidV5(`${firstSource}:a`, NIMBUS_PERSON_NAMESPACE_UUID));
      expect(person?.displayName).toBe("Ada");
      expect(person?.[second], second).toBeNull();
    }
  });
});

describe("a person met again under what they were first known by", () => {
  test.each(HANDLES)("%s, taken off them meanwhile, is put back", (field) => {
    const d = db();
    const ada = resolvePersonForSync(d, { [field]: "ada" }) ?? "";
    resolvePersonForSync(d, { [field]: "ada", canonicalEmail: "ada@example.com" });
    updatePersonHandles(d, ada, { [field]: null });
    expect(resolvePersonForSync(d, { [field]: "ada", displayName: "a.d.a." })).toBe(ada);
    expect(getPersonById(d, ada)).toMatchObject({
      [field]: "ada",
      canonicalEmail: "ada@example.com",
      // A name they had stays; a missing one is filled.
      displayName: OPAQUE.has(field) ? "a.d.a." : "ada",
      linked: true,
    });
  });

  test("a login they have changed since leads to them, and the new one stays", () => {
    const d = db();
    const canonicalEmail = "ada@example.com";
    const ada = resolvePersonForSync(d, { githubLogin: "ada" }) ?? "";
    resolvePersonForSync(d, { githubLogin: "ada", canonicalEmail });
    resolvePersonForSync(d, { githubLogin: "ada-l", canonicalEmail });
    expect(resolvePersonForSync(d, { githubLogin: "ada" })).toBe(ada);
    expect(getPersonById(d, ada)?.githubLogin).toBe("ada-l");
  });

  test("an address they have changed since leads to them, and the new one stays", () => {
    const d = db();
    const ada =
      resolvePersonForSync(d, { githubLogin: "ada", canonicalEmail: "a@old.example" }) ?? "";
    resolvePersonForSync(d, { githubLogin: "ada", canonicalEmail: "a@new.example" });
    expect(resolvePersonForSync(d, { canonicalEmail: "a@old.example", slackHandle: "U1" })).toBe(
      ada,
    );
    expect(getPersonById(d, ada)).toMatchObject({
      canonicalEmail: "a@new.example",
      githubLogin: "ada",
      slackHandle: "U1",
    });
  });
});

describe("one account is one person", () => {
  test.each(HANDLES)("%s: whoever had only the account joins the one with its address", (field) => {
    const d = db();
    const byMail = resolvePersonForSync(d, { canonicalEmail: "ada@example.com" }) ?? "";
    const byAccount = resolvePersonForSync(d, { [field]: "ada" }) ?? "";
    expect(byAccount).not.toBe(byMail);
    expect(resolvePersonForSync(d, { [field]: "ada", canonicalEmail: "ada@example.com" })).toBe(
      byMail,
    );
    expect(getPersonById(d, byAccount)).toBeNull();
    expect(resolvePersonForSync(d, { [field]: "ada" })).toBe(byMail);
  });

  test.each(HANDLES)(
    "%s: two who both have the account, as older versions left them, join",
    (field) => {
      const d = db();
      const byMail = resolvePersonForSync(d, { canonicalEmail: "ada@example.com" }) ?? "";
      const byAccount = resolvePersonForSync(d, { [field]: "ada" }) ?? "";
      const old = resolvePersonForSync(d, { [field]: "x", canonicalEmail: "a@old.example" }) ?? "";
      for (const id of [byMail, old]) updatePersonHandles(d, id, { [field]: "ada" });
      resolvePersonForSync(d, { [field]: "ada", canonicalEmail: "ada@example.com" });
      expect(getPersonById(d, byAccount)).toBeNull();
      expect(getPersonById(d, old)?.[field]).toBeNull();
      expect(getPersonById(d, byMail)?.[field]).toBe("ada");
    },
  );

  test.each(HANDLES)("%s: whoever has another address stays, and gives the account up", (field) => {
    const d = db();
    const before = resolvePersonForSync(d, { [field]: "ada", canonicalEmail: "a@old.example" });
    const after = resolvePersonForSync(d, { canonicalEmail: "a@new.example" }) ?? "";
    resolvePersonForSync(d, { [field]: "ada", canonicalEmail: "a@new.example" });
    expect(resolvePersonForSync(d, { [field]: "ada" })).toBe(after);
    expect(getPersonById(d, before ?? "")).toMatchObject({
      canonicalEmail: "a@old.example",
      [field]: null,
    });
  });
});

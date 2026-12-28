import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { LocalIndex } from "../index/local-index.ts";
import { resolvePersonForSync } from "./linker.ts";
import { findPersonByAccount, getPersonById } from "./person-store.ts";
import { prunePeopleAfterServiceRemoval } from "./prune.ts";

function db(): Database {
  const d = new Database(":memory:");
  LocalIndex.ensureSchema(d);
  return d;
}

describe("monday.com people", () => {
  test("an id joins the person who has the same email, and is found by itself later", () => {
    const d = db();
    const byMail = resolvePersonForSync(d, { canonicalEmail: "dana@example.com" });
    const linked = resolvePersonForSync(d, {
      canonicalEmail: "dana@example.com",
      mondayUserId: "77",
    });
    expect(linked).toBe(byMail);
    expect(resolvePersonForSync(d, { mondayUserId: "77" })).toBe(byMail);
    expect(findPersonByAccount(d, "mondayUserId", "77")?.id).toBe(byMail ?? "");
    expect(getPersonById(d, byMail ?? "")?.mondayUserId).toBe("77");

    // Still the author of another service's item, so the person stays and only the id goes.
    d.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, author_id, synced_at)
       VALUES ('github:1', 'github', 'pr', '1', 'A change', 1, ?, 1)`,
      [byMail],
    );
    prunePeopleAfterServiceRemoval(d, "monday");
    expect(findPersonByAccount(d, "mondayUserId", "77")).toBeNull();
    expect(getPersonById(d, byMail ?? "")?.canonicalEmail).toBe("dana@example.com");
  });

  test("a person made from the id alone joins the one whose address it turns out to be", () => {
    const d = db();
    const byMail = resolvePersonForSync(d, { canonicalEmail: "dana@example.com" });
    const byId = resolvePersonForSync(d, { mondayUserId: "77" });
    expect(byId).not.toBe(byMail);
    d.run(
      `INSERT INTO item (id, service, type, external_id, title, modified_at, author_id, synced_at)
       VALUES ('monday:1', 'monday', 'issue', '1', 'An item', 1, ?, 1)`,
      [byId],
    );
    const hints = { canonicalEmail: "dana@example.com", mondayUserId: "77" };
    expect(resolvePersonForSync(d, hints)).toBe(byMail);
    expect(getPersonById(d, byId ?? "")).toBeNull();
    expect(findPersonByAccount(d, "mondayUserId", "77")?.id).toBe(byMail ?? "");
    expect(d.query("SELECT author_id FROM item WHERE id = 'monday:1'").get()).toEqual({
      author_id: byMail,
    });
  });

  test("a holder with another address stays, and gives up the id", () => {
    const d = db();
    const old = resolvePersonForSync(d, { canonicalEmail: "old@example.com", mondayUserId: "77" });
    const next = resolvePersonForSync(d, { canonicalEmail: "new@example.com" });
    resolvePersonForSync(d, { canonicalEmail: "new@example.com", mondayUserId: "77" });
    expect(findPersonByAccount(d, "mondayUserId", "77")?.id).toBe(next ?? "");
    expect(getPersonById(d, old ?? "")).toMatchObject({
      canonicalEmail: "old@example.com",
      mondayUserId: null,
    });
  });
});

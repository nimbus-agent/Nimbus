import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { LocalIndex } from "../index/local-index.ts";
import { resolvePersonForSync } from "./linker.ts";
import { findPersonByMondayUserId, getPersonById } from "./person-store.ts";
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
    expect(findPersonByMondayUserId(d, "77")?.id).toBe(byMail ?? "");
    expect(getPersonById(d, byMail ?? "")?.mondayUserId).toBe("77");

    prunePeopleAfterServiceRemoval(d, "monday");
    expect(findPersonByMondayUserId(d, "77")).toBeNull();
  });
});

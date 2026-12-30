import { expect, test } from "bun:test";

import { createMemoryIndexDb } from "../connectors/connector-sync-test-helpers.ts";
import { forgetPagesRead, notePagesRead, pagesReadMs } from "./paging-read-store.ts";

test("keeps when each paging tool was last read, also after the clock was set back", () => {
  const db = createMemoryIndexDb();
  expect(pagesReadMs(db, "pagerduty")).toBeNull();
  notePagesRead(db, "pagerduty", 9_000);
  notePagesRead(db, "jira", 5_000);
  expect(pagesReadMs(db, "pagerduty")).toBe(9_000);
  notePagesRead(db, "pagerduty", 6_000);
  expect(pagesReadMs(db, "pagerduty")).toBe(6_000);
  expect(pagesReadMs(db, "jira")).toBe(5_000);
  forgetPagesRead(db, "pagerduty");
  forgetPagesRead(db, "github");
  expect(pagesReadMs(db, "pagerduty")).toBeNull();
  expect(pagesReadMs(db, "jira")).toBe(5_000);
  db.close();
});

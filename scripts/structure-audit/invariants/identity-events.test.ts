// Static rule D59 (Phase 12 Wave 3, invariant I73): Okta's events stay in one table with few doors.
import { describe, expect, test } from "bun:test";
import { checkIdentityEvents } from "./identity-events.ts";

const G = "packages/gateway/src/";
const erase =
  'import { e } from "../identity-events/store.ts"; eraseIdentityEventsForService(db, id);';
const clean = [
  { relPath: `${G}commands/data-delete.ts`, contents: erase },
  { relPath: `${G}index/item-store.ts`, contents: erase },
];
const rulesWith = (path: string, contents: string): string[] =>
  checkIdentityEvents([...clean, { relPath: G + path, contents }]).map((v) => v.rule);

describe("D59 - Okta's events stay in one table with few doors", () => {
  test("a clean tree has nothing to report, and an erasure that is gone is", () => {
    expect(checkIdentityEvents(clean)).toEqual([]);
    expect(checkIdentityEvents([]).map((v) => v.rule)).toEqual([
      "identity-event-erase",
      "identity-event-erase",
    ]);
  });

  test.each([
    ["agents/x.ts", "db.query('SELECT ip FROM identity_event')", "identity-event-table"],
    ["agents/x.ts", 'import { s } from "../identity-events/store.ts";', "identity-event-door"],
    ["ipc/x.ts", 'await import("../identity-events/store.ts");', "identity-event-door"],
    ["connectors/okta-sync.ts", "ctx.upsertItem(row);", "identity-event-item"],
    ["connectors/okta-events.ts", "upsertMapped(ctx, rows, map);", "identity-event-item"],
  ])("%s: %s", (path, contents, rule) => {
    expect(rulesWith(path, contents)).toEqual([rule]);
    expect(rulesWith(path, `// ${contents}`)).toEqual([]);
    expect(rulesWith(path.replace(".ts", ".test.ts"), contents)).toEqual([]);
  });

  test("its own files may", () => {
    expect(
      rulesWith("identity-events/store.ts", "dbRun(db, 'DELETE FROM identity_event')"),
    ).toEqual([]);
    expect(rulesWith("connectors/okta-sync.ts", 'from "../identity-events/store.ts"')).toEqual([]);
  });
});

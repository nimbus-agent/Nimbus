// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are source text that the rule compares, not JS templates.
// Static rule D60 (Phase 12 Wave 4, invariant I74): the Okta access review keeps a day, and only reads.
import { describe, expect, test } from "bun:test";
import { checkOktaAccess } from "./okta-access.ts";

const G = "packages/gateway/src/";
const erase = "eraseOktaAccessForService(db, id);";
const clean = [
  { relPath: `${G}commands/data-delete.ts`, contents: erase },
  { relPath: `${G}index/item-store.ts`, contents: erase },
];
const rulesWith = (path: string, contents: string): string[] =>
  checkOktaAccess([...clean, { relPath: G + path, contents }]).map((v) => v.rule);

describe("D60 - the Okta access review", () => {
  test("a clean tree has nothing to report", () => {
    expect(checkOktaAccess(clean)).toEqual([]);
  });

  test.each([
    ["okta-access/read.ts", "q('UPDATE okta_access_run SET x = 1')", "okta-access-writer"],
    ["okta-access/read.ts", "q('insert or ignore into okta_access_app')", "okta-access-writer"],
    ["okta-access/read.ts", "q('DELETE FROM \"okta_access_app\"')", "okta-access-writer"],
    ["okta-access/read.ts", "q('INSERT INTO main.okta_access_app')", "okta-access-writer"],
    ["search/x.ts", "q('SELECT * FROM okta_access_assignment')", "okta-access-reader"],
    ["connectors/okta-events.ts", 'const t = "user.authentication.sso";', "okta-access-event"],
    ["okta-access/log.ts", 'const p = "/api/v1/users";', "okta-access-request"],
    ["okta-access/sync.ts", "const p = `/api/v1/apps/${appId}/lifecycle`;", "okta-access-request"],
    ["okta-access/sync.ts", "await fetch(url, init);", "okta-access-request"],
    ["okta-access/sync.ts", "await org.fetch(url, init);", "okta-access-request"],
    ["connectors/okta-read.ts", 'const init = { method: "POST" };', "okta-access-request"],
    ["okta-access/unused.ts", 'import { x } from "../connectors/a.ts";', "okta-access-pure"],
    ["agents/_lib/access-review-okta.ts", "await fetch(url);", "okta-access-pure"],
  ])("%s: %s", (path, contents, rule) => {
    expect(rulesWith(path, contents)).toEqual([rule]);
    expect(rulesWith(path, `// ${contents}`)).toEqual([]);
    expect(rulesWith(path.replace(".ts", ".test.ts"), contents)).toEqual([]);
  });

  test.each([
    ["okta-access/store.ts", "q('DELETE FROM okta_access_app')"],
    ["okta-access/read.ts", "q('SELECT * FROM okta_access_app')"],
    ["okta-access/answers.ts", 'const t = "user.authentication.sso";'],
    ["okta-access/sync.ts", "const p = `/api/v1/apps/${appId}/users`;"],
    ["okta-access/sync.ts", "options.fetch ?? oktaNetworkFetch"],
    ["connectors/okta-read.ts", "return org.fetch(url, { headers });"],
    ["engine/x.ts", 'const id = "okta_access";'],
  ])("%s may: %s", (path, contents) => {
    expect(rulesWith(path, contents)).toEqual([]);
  });

  test("an erasure that is gone", () => {
    expect(checkOktaAccess([]).map((v) => v.rule)).toEqual([
      "okta-access-erase",
      "okta-access-erase",
    ]);
  });
});

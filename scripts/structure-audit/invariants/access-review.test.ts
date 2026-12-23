// Static rule D58 (Phase 12 Wave 4, invariant I72): the access review only reads AWS, and keeps its doors.
import { describe, expect, test } from "bun:test";
import { checkAccessReview } from "./access-review.ts";

const G = "packages/gateway/src/";
const erase = "eraseAccessReviewForService(db, id);";
const clean = [
  { relPath: `${G}commands/data-delete.ts`, contents: erase },
  { relPath: `${G}index/item-store.ts`, contents: erase },
];
const rulesWith = (path: string, contents: string): string[] =>
  checkAccessReview([...clean, { relPath: G + path, contents }]).map((v) => v.rule);

describe("D58 - the access review only reads AWS", () => {
  test("a clean tree has nothing to report", () => {
    expect(checkAccessReview(clean)).toEqual([]);
  });

  test.each([
    ["engine/x.ts", 'run(["iam", "delete-role"]);', "access-aws-command"],
    ["engine/x.ts", 'const v = "generate-service-last-accessed-details";', "access-aws-command"],
    ["engine/x.ts", 'run(["sts", "get-caller-identity"]);', "access-aws-command"],
    ["access/aws-iam.ts", 'run(["iam", "delete-role-policy"]);', "access-aws-command"],
    ["access/aws-iam.ts", 'run(["sts", "assume-role"]);', "access-aws-command"],
    ["access/aws-iam.ts", 'run(["iam", verb]);', "access-aws-command"],
    ["access/sync.ts", "dbRun(db, `UPDATE access_run SET x = 1`)", "access-writer"],
    ["engine/x.ts", "q('delete from access_use')", "access-writer"],
    ["engine/x.ts", "q('DELETE FROM \"access_use\"')", "access-writer"],
    ["engine/x.ts", "q('INSERT INTO main.access_use')", "access-writer"],
    ["engine/x.ts", "q('INSERT OR IGNORE INTO access_subject (a)')", "access-writer"],
    ["access/unused.ts", 'import { x } from "../connectors/a.ts";', "access-rules-pure"],
    ["access/read.ts", "await fetch(url);", "access-rules-pure"],
    ["access/read.ts", "await deps.fetch(url);", "access-rules-pure"],
    ["access/read.ts", 'import { spawn } from "node:child_process";', "access-rules-pure"],
    ["access/read.ts", 'Bun.spawn(["curl", url]);', "access-rules-pure"],
    ["access/read.ts", 'Bun.spawnSync(["curl", url]);', "access-rules-pure"],
    ["access/unused.ts", "await Bun.$`curl x`;", "access-rules-pure"],
    ["engine/x.ts", 'run(["account", "list-regions"]);', "access-aws-command"],
    ["access/aws-iam.ts", 'run(["account", "enable-region"]);', "access-aws-command"],
    ["config/pack-settable.ts", 'const T = ["access_review"];', "access-pack"],
  ])("%s: %s", (path, contents, rule) => {
    expect(rulesWith(path, contents)).toEqual([rule]);
    expect(rulesWith(path, `// ${contents}`)).toEqual([]);
    expect(rulesWith(path.replace(".ts", ".test.ts"), contents)).toEqual([]);
  });

  test.each([
    ["access/aws-iam.ts", 'run(["sts", "get-caller-identity"]);'],
    ["access/aws-iam.ts", 'run(["account", "list-regions"]);'],
    ["access/aws-iam.ts", 'run(["iam",\n  "get-account-authorization-details", "--no-paginate"]);'],
    ["connectors/aws-cost-explorer.ts", 'run(["sts", "get-caller-identity"]);'],
    ["access/store.ts", "dbRun(db, 'DELETE FROM access_use')"],
    ["engine/x.ts", 'const table = "access_policy";'],
  ])("%s may: %s", (path, contents) => {
    expect(rulesWith(path, contents)).toEqual([]);
  });

  test("an erasure that is gone", () => {
    expect(checkAccessReview([]).map((v) => v.rule)).toEqual(["access-erase", "access-erase"]);
  });
});

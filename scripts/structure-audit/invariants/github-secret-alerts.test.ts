// Static rule D60 (Phase 12, invariant I74): the secret GitHub found is neither asked for nor read.
import { describe, expect, test } from "bun:test";
import { checkGithubSecretAlerts } from "./github-secret-alerts.ts";

const G = "packages/gateway/src/";
const REQUEST = "connectors/github-security/alert-request.ts";
const asks = 'const p = "secret-scanning/alerts"; query.set("hide_secret", "true");';
const clean = [{ relPath: G + REQUEST, contents: asks }];
const rulesWith = (path: string, contents: string): string[] =>
  checkGithubSecretAlerts([...clean, { relPath: G + path, contents }]).map((v) => v.rule);

describe("D60 - the secret GitHub found is neither asked for nor read", () => {
  test("a clean tree has nothing to report, and a request that no longer hides the value is", () => {
    expect(checkGithubSecretAlerts(clean)).toEqual([]);
    const open = [{ relPath: G + REQUEST, contents: 'const p = "secret-scanning/alerts";' }];
    for (const files of [open, []]) {
      expect(checkGithubSecretAlerts(files).map((v) => v.rule)).toEqual(["github-secret-hidden"]);
    }
  });

  test.each([
    ["connectors/github-sync.ts", "fetch(`/secret-scanning/alerts`)", "github-secret-asked"],
    ["connectors/github-security/a.ts", 'alert["secret"]', "github-secret-read"],
    ["connectors/github-security/a.ts", "alert.secret", "github-secret-read"],
    ["connectors/github-security/a.ts", "const { number, secret } = alert;", "github-secret-read"],
    ["connectors/github-security/a.ts", "const { secret: value } = alert;", "github-secret-read"],
    ["connectors/github-security-sync.ts", 'a["resolution_comment"]', "github-secret-read"],
    ["connectors/github-security/a.ts", "a.dismissed_comment", "github-secret-read"],
  ])("%s: %s", (path, contents, rule) => {
    expect(rulesWith(path, contents)).toEqual([rule]);
    expect(rulesWith(path, `// ${contents}`)).toEqual([]);
    expect(rulesWith(path.replace(".ts", ".test.ts"), contents)).toEqual([]);
  });

  test("what plants such a value for a test may, and so may the name of the list", () => {
    expect(rulesWith("connectors/github-security/testing/alerts.ts", 'a["secret"]')).toEqual([]);
    expect(rulesWith("connectors/github-security/a.ts", 'of("secret"); list === "secret"')).toEqual(
      [],
    );
    expect(
      rulesWith("connectors/github-security/a.ts", "const x = { secret: new Set([]) };"),
    ).toEqual([]);
    expect(rulesWith("connectors/other.ts", 'alert["secret"]')).toEqual([]);
  });
});

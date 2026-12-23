import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAccessReviewConfig, readAccessReviewConfig } from "./access-review-toml.ts";
import { resetLayeredConfigsForTests } from "./layered-config.ts";
import { mergeLayerDocs, parseLayerDoc } from "./layered-merge.ts";
import { checkPackFragment } from "./pack-settable.ts";

const read = (text: string) =>
  readAccessReviewConfig(
    mergeLayerDocs([parseLayerDoc({ kind: "base", id: "base", path: "/x" }, text)]).sections,
  );
const OFF = {
  aws: false,
  unusedDays: 30,
  ignore: [],
  okta: false,
  oktaIgnore: [],
  terraform: [],
};
const TF = `[[access_review.terraform]]
account = "123456789012"
repo = "acme/infra"
base = "release/2026"
files = ["envs/prod/iam.tf"]
`;

describe("[access_review]", () => {
  test("nothing is read from AWS until the owner says so", () => {
    expect(read("[deps]\nwatch_threshold = 0.5\n")).toEqual(OFF);
    expect(read("[access_review]\n")).toEqual(OFF);
    expect(read(TF)).toMatchObject({ aws: false, terraform: [{ repo: "acme/infra" }] });
  });

  test("reads every key", () => {
    const ignore =
      '"arn:aws:iam::123456789012:role/break-glass*", "arn:*:iam::*:user/ops/*", "arn:aws:iam::123456789012:role/team!#ops/x"';
    expect(
      read(
        `[access_review]\naws = true\nunused_days = 90\nignore = [${ignore}]\nokta = true\nokta_ignore = ["break-glass@acme.example", "Payroll EU"]\n${TF}${TF.replace("123456789012", "210987654321")}`,
      ),
    ).toEqual({
      aws: true,
      unusedDays: 90,
      ignore: [
        "arn:aws:iam::123456789012:role/break-glass*",
        "arn:*:iam::*:user/ops/*",
        "arn:aws:iam::123456789012:role/team!#ops/x",
      ],
      okta: true,
      oktaIgnore: ["break-glass@acme.example", "Payroll EU"],
      terraform: ["123456789012", "210987654321"].map((account) => ({
        account,
        repo: "acme/infra",
        base: "release/2026",
        files: ["envs/prod/iam.tf"],
      })),
    });
  });

  const main = (line: string) => `[access_review]\n${line}\n`;
  const files = (list: string) => TF.replace('["envs/prod/iam.tf"]', list);
  test.each([
    ["an unknown key", main("azure = true"), /unknown key "azure"/],
    ["aws that is no boolean", main('aws = "yes"'), /aws must be true or false/],
    ["okta that is no boolean", main("okta = 1"), /okta must be true or false/],
    ["an okta_ignore with a pattern", main('okta_ignore = ["break-glass*"]'), /no \* or \?/],
    ["an empty okta_ignore entry", main('okta_ignore = [""]'), /okta_ignore/],
    ["one with a space at its end", main('okta_ignore = ["dana "]'), /okta_ignore/],
    ["too few days", main("unused_days = 29"), /30 to 365/],
    ["too many days", main("unused_days = 366"), /30 to 365/],
    ["half a day", main("unused_days = 30.5"), /30 to 365/],
    ["days as text", main('unused_days = "30"'), /30 to 365/],
    ["an ignore that is no ARN", main('ignore = ["break-glass"]'), /IAM ARN/],
    ["an ignore with six stars", main('ignore = ["arn:aws:iam::*:role/*a*b*c*d*"]'), /at most 5/],
    ["an ignore of another service", main('ignore = ["arn:aws:s3:::bucket"]'), /IAM ARN/],
    ["a second table", main("aws = true") + main("aws = false"), /redefine/],
    ["an unknown sub-table", "[access_review.okta]\nx = 1\n", /only one/],
    ["a single terraform table", TF.replace("[[", "[").replace("]]", "]"), /only one/],
    ["an account that is no id", TF.replace("123456789012", "12345"), /12-digit/],
    ["an account without quotes", TF.replace('"123456789012"', "123456789012"), /12-digit/],
    ["the same account twice", TF + TF, /listed twice/],
    ["a repository that is a path", TF.replace("acme/infra", "acme/.."), /owner\/name/],
    ["a branch that climbs", TF.replace("release/2026", "a/../b"), /branch name/],
    ["a branch that is an option", TF.replace("release/2026", "-f"), /branch name/],
    ["no files", files("[]"), /1 to 20/],
    ["a file outside the repository", files('["../iam.tf"]'), /\.tf file/],
    ["a file that is not Terraform", files('["iam.json"]'), /\.tf file/],
    ["the same file twice", files('["a.tf", "a.tf"]'), /listed twice/],
    ["21 terraform tables", TF.repeat(21), /at most 20/],
  ])("%s refuses the whole section", (_name, text, why) => {
    expect(() => read(text)).toThrow(why);
  });
});

test("the loader returns the refusal, and a role pack cannot set the section", () => {
  const dir = mkdtempSync(join(tmpdir(), "nimbus-access-toml-"));
  try {
    const file = join(dir, "nimbus.toml");
    writeFileSync(file, "[access_review]\naws = true\n");
    expect(loadAccessReviewConfig(dir)).toMatchObject({ kind: "ok", config: { aws: true } });
    writeFileSync(file, "[access_review]\nawz = true\n");
    expect(loadAccessReviewConfig(dir)).toMatchObject({ kind: "error" });
  } finally {
    resetLayeredConfigsForTests();
    rmSync(dir, { recursive: true, force: true });
  }
  expect(JSON.stringify(checkPackFragment("[access_review]\naws = true\n", () => []))).toContain(
    "access_review",
  );
});

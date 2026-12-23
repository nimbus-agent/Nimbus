import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessReadOptions } from "./access-draft-executor.ts";
import { accessReadInput, isListedAccessRead } from "./access-read.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-access-read-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const listed = (toml: string) => {
  writeFileSync(join(dir, "nimbus.toml"), toml, "utf8");
  return accessReadOptions(dir).accessReadFiles();
};

test("the readable files are the ones the config lists now", () => {
  const { accessReadFiles } = accessReadOptions(dir);
  const toml = `[access_review]
aws = true
[[access_review.terraform]]
account = "123456789012"
repo = "acme/infra"
base = "main"
files = ["iam.tf"]
`;
  const files = listed(toml);
  expect(files).toMatchObject([{ repo: "acme/infra", base: "main", files: ["iam.tf"] }]);
  expect(accessReadFiles()).toEqual(files);
  const input = { owner: "acme", repo: "infra", ref: "main", paths: ["iam.tf"] };
  expect(files.map(accessReadInput)).toEqual([input]);
  expect(isListedAccessRead(input, files)).toBe(true);
  expect(isListedAccessRead({ ...input, paths: ["other.tf"] }, files)).toBe(false);
});

test("a section that does not read lists none", () => {
  expect(listed("[access_review]\naws = 1\n")).toEqual([]);
});

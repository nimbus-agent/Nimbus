/**
 * Every source file is text to git.
 *
 * One NUL byte, typed as itself inside a string, makes git call the whole file binary: GitHub shows no diff for it and a
 * review sees nothing. A lone carriage return does the same to the line-ending rules. Written as an escape (`\u0000`,
 * `\r`) the string is the same and the file stays text.
 */
import { expect, test } from "bun:test";

import { REPO_ROOT } from "./lib.ts";

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx|rs|sql|json|toml|ya?ml|mdx?|css|html|svg|sh|ps1)$/;

/** Source files in `git ls-files --eol` output that git takes for binary (`-text` for the staged content). */
function binarySources(listing: string): string[] {
  return listing
    .split("\n")
    .filter((row) => row.startsWith("i/-text"))
    .map((row) => row.slice(row.indexOf("\t") + 1))
    .filter((path) => SOURCE.test(path));
}

test("a source file that git takes for binary is found, and an image is not", () => {
  const listing = [
    "i/lf    w/lf    attr/text eol=lf      \tpackages/a/src/fine.ts",
    "i/-text w/-text attr/text eol=lf      \tpackages/a/src/has-nul.ts",
    "i/-text w/-text attr/-text            \tdocs/assets/logo.png",
    "",
  ].join("\n");
  expect(binarySources(listing)).toEqual(["packages/a/src/has-nul.ts"]);
});

test("git takes every tracked source file for text", () => {
  const git = Bun.spawnSync(["git", "ls-files", "--eol"], { cwd: REPO_ROOT, windowsHide: true });
  expect(git.exitCode).toBe(0);
  const listing = git.stdout.toString();
  // An empty listing would pass for the wrong reason.
  expect(listing).toContain("\tpackage.json");
  expect(binarySources(listing)).toEqual([]);
});

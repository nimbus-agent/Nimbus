import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resetLayeredConfigsForTests } from "./layered-config.ts";
import { resetGithubTomlWarningsForTests } from "./nimbus-toml/github.ts";
import {
  DEFAULT_NIMBUS_GITHUB_TOML,
  loadNimbusGithubFromConfigDir,
  loadNimbusGithubFromPath,
  parseNimbusGithubToml,
} from "./nimbus-toml.ts";

let warnings: string[];
let restore: () => void;
beforeEach(() => {
  warnings = [];
  resetGithubTomlWarningsForTests();
  const spy = spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
    warnings.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  restore = () => spy.mockRestore();
});
afterEach(() => {
  restore();
  resetLayeredConfigsForTests();
});

describe("[github] watch_repos", () => {
  test("reads both spellings", () => {
    const out = parseNimbusGithubToml('[github]\nwatch_repos = ["acme/pay", "github:acme/web"]\n');
    expect(out.watchRepos).toEqual(["acme/pay", "acme/web"]);
    expect(warnings).toEqual([]);
  });

  test("de-duplicates case-insensitively, keeping the first spelling", () => {
    const out = parseNimbusGithubToml(
      '[github]\nwatch_repos = ["Acme/Pay", "github:acme/pay", "acme/PAY"]\n',
    );
    expect(out.watchRepos).toEqual(["Acme/Pay"]);
  });

  test("skips another provider, a URL and three segments, each warned by name", () => {
    const out = parseNimbusGithubToml(
      '[github]\nwatch_repos = ["gitlab:g/p", "https://github.com/a/b", "a/b/c", "ok/repo", "../x"]\n',
    );
    expect(out.watchRepos).toEqual(["ok/repo"]);
    const text = warnings.join("");
    for (const bad of ["gitlab:g/p", "https://github.com/a/b", "a/b/c", "../x"]) {
      expect(text).toContain(bad);
    }
    expect(warnings).toHaveLength(4);
  });

  test("a control character in a refused entry is shown escaped, never raw", () => {
    parseNimbusGithubToml('[github]\nwatch_repos = ["a/b\\u202e"]\n');
    parseNimbusGithubToml('[github]\nwatch_repos = ["bad\u202e/x"]\n');
    expect(warnings.join("")).not.toContain("\u202e");
  });

  test("warns once per unknown key", () => {
    const out = parseNimbusGithubToml(
      '[github]\nwatch_repo = ["a/b"]\nfoo = 1\nwatch_repos = []\n',
    );
    expect(out.watchRepos).toEqual([]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("watch_repo");
    expect(warnings[1]).toContain("foo");
  });

  test("reads a multi-line array, with comments and a trailing comma", () => {
    const out = parseNimbusGithubToml(
      [
        "[github]",
        "watch_repos = [",
        '  "acme/pay", # the payments service',
        '  "github:acme/web",',
        '  "acme/api",',
        "]",
        'other = "x"',
      ].join("\n"),
    );
    expect(out.watchRepos).toEqual(["acme/pay", "acme/web", "acme/api"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("other");
  });

  test("an unterminated array stops at the next key or header, warns, and leaves later keys parsed", () => {
    const out = parseNimbusGithubToml(
      '[github]\nwatch_repos = [\n  "acme/pay",\nfoo = 1\n[llm]\nx = 1\n',
    );
    expect(out.watchRepos).toEqual([]);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("unterminated");
    expect(warnings[1]).toContain("foo");
    const atHeader = parseNimbusGithubToml(
      '[github]\nwatch_repos = [\n  "acme/pay",\n[llm]\nx = 1\n',
    );
    expect(atHeader.watchRepos).toEqual([]);
    expect(warnings.join("")).toContain("unterminated");
  });

  test("a config text warns once, and again only when the text changes", () => {
    const text = '[github]\nwatch_repos = ["bad"]\n';
    parseNimbusGithubToml(text);
    parseNimbusGithubToml(text);
    expect(warnings).toHaveLength(1);
    parseNimbusGithubToml('[github]\nwatch_repos = ["bad2"]\n');
    expect(warnings).toHaveLength(2);
  });

  test("missing section or file gives the empty default", () => {
    expect(parseNimbusGithubToml("[llm]\nx = 1\n").watchRepos).toEqual([]);
    expect(loadNimbusGithubFromPath(join(tmpdir(), "no-such-nimbus.toml"))).toEqual(
      DEFAULT_NIMBUS_GITHUB_TOML,
    );
    expect(warnings).toEqual([]);
  });

  test("a malformed array is empty plus a warning, not a thrown section", () => {
    const out = parseNimbusGithubToml('[github]\nwatch_repos = "acme/pay"\n');
    expect(out.watchRepos).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("watch_repos");
  });

  test("keys of another section are not read", () => {
    const out = parseNimbusGithubToml(
      '[other]\nwatch_repos = ["a/b"]\n[github]\nwatch_repos = ["c/d"]',
    );
    expect(out.watchRepos).toEqual(["c/d"]);
  });

  describe("layered reader", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "nimbus-github-toml-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    test("reads the base file, single-line and multi-line", () => {
      writeFileSync(
        join(dir, "nimbus.toml"),
        '[github]\nwatch_repos = [\n  "acme/pay",\n  "acme/web"\n]\n',
      );
      expect(loadNimbusGithubFromConfigDir(dir).watchRepos).toEqual(["acme/pay", "acme/web"]);
    });

    test("a profile overlay overrides the base value", () => {
      writeFileSync(join(dir, "nimbus.toml"), '[github]\nwatch_repos = ["acme/base"]\n');
      writeFileSync(join(dir, "nimbus.work.toml"), '[github]\nwatch_repos = ["acme/work"]\n');
      writeFileSync(join(dir, ".nimbus-profile"), "work");
      expect(loadNimbusGithubFromConfigDir(dir).watchRepos).toEqual(["acme/work"]);
    });

    test("no file gives the default", () => {
      expect(loadNimbusGithubFromConfigDir(dir)).toEqual(DEFAULT_NIMBUS_GITHUB_TOML);
    });
  });
});

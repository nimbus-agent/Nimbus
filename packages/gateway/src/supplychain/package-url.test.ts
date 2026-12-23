import { describe, expect, test } from "bun:test";
import {
  matchesPattern,
  parsePackageUrl,
  pypiName,
  registryQuestion,
  withVersion,
} from "./package-url.ts";
import { githubRepositoryOf, isRepositoryName } from "./repository-name.ts";

describe("parsePackageUrl", () => {
  test("reads the type, the scoped name and the version", () => {
    const scoped = { type: "npm", name: "@acme/web", version: "1.2.3", qualified: false };
    expect(parsePackageUrl("pkg:npm/%40acme/web@1.2.3")).toEqual(scoped);
    expect(parsePackageUrl("pkg:npm/@acme/web@1.2.3")).toEqual(scoped);
    expect(parsePackageUrl("pkg:npm/%40acme%2Fweb@1.2.3")).toEqual(scoped);
    expect(parsePackageUrl("pkg:npm/@acme/web")).toEqual({ ...scoped, version: undefined });
    expect(parsePackageUrl("pkg:PyPI/requests@2.0?x=y")).toMatchObject({
      type: "pypi",
      qualified: true,
    });
  });

  test("refuses what is not a package URL", () => {
    for (const bad of ["", "npm/x@1", "pkg:npm", "pkg:npm/%zz@1", `pkg:npm/${"a".repeat(1000)}`]) {
      expect(parsePackageUrl(bad)).toBeUndefined();
    }
  });
});

test("withVersion completes an exact version, and nothing else", () => {
  expect(withVersion("pkg:npm/%40a/b", "1.0.0")).toBe("pkg:npm/%40a/b@1.0.0");
  expect(withVersion("pkg:pypi/six", "1.16")).toBe("pkg:pypi/six@1.16");
  for (const [purl, version] of [
    ["pkg:npm/b@2.0.0", "1.0.0"],
    ["pkg:npm/b", "^1.0.0"],
    ["pkg:pypi/six", ">= 2,< 4"],
    ["pkg:npm/b?repository_url=x", "1.0.0"],
    ["pkg:golang/a/b", "v1.0.0"],
    ["pkg:npm/b", null],
  ] as const) {
    expect(withVersion(purl, version)).toBe(purl);
  }
});

describe("matchesPattern", () => {
  test("a star stands for any run of characters", () => {
    const yes = [
      ["@acme/*", "@acme/web"],
      ["acme-*", "acme-"],
      ["*-internal", "a-internal"],
      ["a*b*c", "axxbyyc"],
      ["*", "anything"],
      ["web", "web"],
    ] as const;
    const no = [
      ["@acme/*", "@acme-x/web"],
      ["web", "web2"],
      ["ab*ba", "aba"],
      ["a*b*c", "acb"],
    ] as const;
    for (const [pattern, name] of yes) expect(matchesPattern(pattern, name)).toBe(true);
    for (const [pattern, name] of no) expect(matchesPattern(pattern, name)).toBe(false);
  });
});

describe("registryQuestion", () => {
  const known = {
    privatePackages: ["@secret/*", "acme-internal*", "Billing_Core"],
    repos: ["acme/api"],
  };
  const kind = (purl: string) => registryQuestion(purl, known).kind;

  test("asks about a public name, in the registry's own spelling", () => {
    expect(registryQuestion("pkg:npm/%40babel/core@7.0.0-beta.1", known)).toEqual({
      kind: "ask",
      type: "npm",
      name: "@babel/core",
      version: "7.0.0-beta.1",
    });
    expect(registryQuestion("pkg:pypi/Typing_Extensions@4.1", known)).toEqual({
      kind: "ask",
      type: "pypi",
      name: "typing-extensions",
      version: "4.1",
    });
  });

  test("withholds a listed name however it is spelled", () => {
    for (const purl of [
      "pkg:npm/%40secret/x@1.0.0",
      "pkg:npm/%40SECRET/x@1.0.0",
      "pkg:npm/acme-internal-web@1.0.0",
      "pkg:pypi/Acme_Internal@1.0",
      "pkg:pypi/acme.internal@1.0",
      "pkg:pypi/billing-core@1.0",
    ]) {
      expect(kind(purl)).toBe("withheld");
    }
  });

  test("withholds the owner's own scope, another registry and a name outside the grammar", () => {
    for (const purl of [
      "pkg:npm/%40ACME/web@1.0.0",
      "pkg:npm/web@1.0.0?repository_url=https://npm.acme.example",
      "pkg:npm/a/../b@1.0.0",
      "pkg:npm/%2e%2e@1.0.0",
      "pkg:npm/a%20b@1.0.0",
    ]) {
      expect(kind(purl)).toBe("withheld");
    }
    for (const purl of ["pkg:npm/web@..%2Fx", "pkg:pypi/requests@1.0%2F..%2F"]) {
      expect(kind(purl)).toBe("not_covered");
    }
  });

  test("has no question for another ecosystem or a version range", () => {
    expect(kind("pkg:golang/github.com/a/b@v1.0.0")).toBe("not_covered");
    expect(kind("pkg:npm/web")).toBe("not_covered");
    expect(kind("not a purl")).toBe("not_covered");
  });

  test("pypiName folds every separator run", () => {
    expect(pypiName("A.b__C-d")).toBe("a-b-c-d");
  });
});

describe("repository names", () => {
  test("owner/name only", () => {
    expect(isRepositoryName("acme/api.js")).toBe(true);
    for (const bad of ["acme", "acme/", "/api", "a/b/c", "a/.", "a/..", "-a/b", "a/b c", "a/b\n"]) {
      expect(isRepositoryName(bad)).toBe(false);
    }
  });

  test("reads the forms packages use, github.com only", () => {
    for (const form of [
      "acme/api",
      "github:acme/api",
      "https://github.com/acme/api",
      "https://github.com/acme/api/",
      "https://www.github.com/acme/api.git",
      "git+https://github.com/acme/api.git#main",
      "git://github.com/acme/api.git",
      "ssh://git@github.com/acme/api.git",
      "git+ssh://git@github.com/acme/api.git",
      "git@github.com:acme/api.git",
    ]) {
      expect(githubRepositoryOf(form)).toBe("acme/api");
    }
    for (const other of [
      "https://gitlab.com/acme/api",
      "gitlab:acme/api",
      "https://github.com.evil.example/acme/api",
      "https://evil.example/github.com/acme/api",
      "https://github.com/acme/api/tree/main",
      "https://github.com/acme",
      "",
    ]) {
      expect(githubRepositoryOf(other)).toBeUndefined();
    }
  });
});

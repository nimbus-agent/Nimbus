import { describe, expect, test } from "bun:test";

import {
  normalizeAdvisoryId,
  normalizePackage,
  normalizeSeverity,
  normalizeStatus,
  parseForgeRepoUrn,
  repoUrnFromUrl,
} from "./normalize.ts";

describe("normalizeSeverity", () => {
  test("maps each source vocabulary", () => {
    expect(normalizeSeverity("sonarqube", "BLOCKER")).toBe("critical");
    expect(normalizeSeverity("sonarqube", "CRITICAL")).toBe("high");
    expect(normalizeSeverity("sonarqube", "MAJOR")).toBe("medium");
    expect(normalizeSeverity("sonarqube", "MINOR")).toBe("low");
    expect(normalizeSeverity("sonarqube", "INFO")).toBe("info");
    expect(normalizeSeverity("wiz", "INFORMATIONAL")).toBe("info");
    expect(normalizeSeverity("snyk", "High")).toBe("high");
    expect(normalizeSeverity("semgrep", 7)).toBeNull();
    expect(normalizeSeverity("snyk", "moderate")).toBe("medium");
    expect(normalizeSeverity("snyk", "__proto__")).toBeNull();
    expect(normalizeSeverity("sonarqube", "constructor")).toBeNull();
  });
});

describe("normalizeStatus", () => {
  test("semgrep", () => {
    expect(normalizeStatus("semgrep", { status: "open", triage: "ignored" })).toBe("suppressed");
    expect(normalizeStatus("semgrep", { status: "fixed" })).toBe("resolved");
    expect(normalizeStatus("semgrep", { status: "removed" })).toBe("resolved");
    expect(normalizeStatus("semgrep", { status: "ignored" })).toBe("suppressed");
    expect(normalizeStatus("semgrep", { status: "open", triage: "muted" })).toBe("suppressed");
  });
  test("semgrep: the API's reviewing, fixing and provisionally_ignored values", () => {
    expect(normalizeStatus("semgrep", { status: "reviewing", triage: "reviewing" })).toBe("open");
    expect(normalizeStatus("semgrep", { status: "fixing", triage: "fixing" })).toBe("open");
    expect(normalizeStatus("semgrep", { status: "provisionally_ignored" })).toBe("suppressed");
    expect(normalizeStatus("semgrep", { status: "open", triage: "provisionally_ignored" })).toBe(
      "suppressed",
    );
    expect(normalizeStatus("semgrep", { status: "open", triage: "reopened" })).toBe("open");
  });
  test("sonarqube", () => {
    expect(normalizeStatus("sonarqube", { status: "RESOLVED", resolution: "FALSE-POSITIVE" })).toBe(
      "suppressed",
    );
    expect(normalizeStatus("sonarqube", { status: "RESOLVED", resolution: "WONTFIX" })).toBe(
      "suppressed",
    );
    expect(normalizeStatus("sonarqube", { status: "CLOSED", resolution: "FIXED" })).toBe(
      "resolved",
    );
    expect(normalizeStatus("sonarqube", { status: "REOPENED" })).toBe("open");
    expect(normalizeStatus("sonarqube", { status: "RESOLVED", resolution: "ACCEPTED" })).toBe(
      "suppressed",
    );
    expect(normalizeStatus("sonarqube", { status: "CLOSED", resolution: "FALSE_POSITIVE" })).toBe(
      "suppressed",
    );
    expect(normalizeStatus("sonarqube", { status: "FALSE_POSITIVE" })).toBe("suppressed");
    expect(normalizeStatus("sonarqube", { status: "ACCEPTED" })).toBe("suppressed");
    expect(normalizeStatus("sonarqube", { status: "FIXED" })).toBe("resolved");
    expect(normalizeStatus("sonarqube", { status: "CONFIRMED" })).toBe("open");
    expect(normalizeStatus("sonarqube", { status: "OPEN" })).toBe("open");
  });
  test("wiz, snyk, gitguardian, trivy", () => {
    expect(normalizeStatus("wiz", { status: "REJECTED" })).toBe("suppressed");
    expect(normalizeStatus("wiz", { status: "IN_PROGRESS" })).toBe("open");
    expect(normalizeStatus("wiz", { status: "RESOLVED" })).toBe("resolved");
    expect(normalizeStatus("snyk", { ignored: true })).toBe("suppressed");
    expect(normalizeStatus("snyk", {})).toBe("open");
    expect(normalizeStatus("gitguardian", { status: "RESOLVED" })).toBe("resolved");
    expect(normalizeStatus("gitguardian", { status: "IGNORED" })).toBe("suppressed");
    expect(normalizeStatus("gitguardian", { status: "TRIGGERED" })).toBe("open");
    expect(normalizeStatus("trivy", { status: "anything" })).toBe("open");
  });
});

describe("normalizePackage", () => {
  test("canonical keys", () => {
    expect(normalizePackage("npm", "@Scope/Pkg")).toBe("npm:@scope/pkg");
    expect(normalizePackage("pip", "Foo_Bar")).toBe("pypi:foo-bar");
    expect(normalizePackage(null, "lodash")).toBe("unknown:lodash");
    expect(normalizePackage("npm", null)).toBeNull();
    expect(normalizePackage("", "lodash")).toBe("unknown:lodash");
    expect(normalizePackage("rubygems", "Rails")).toBe("gem:rails");
    // Go module paths are case-sensitive: the case is kept.
    expect(normalizePackage("gomod", "Example.com/X")).toBe("go:Example.com/X");
    expect(normalizePackage("go", "example.com/M")).not.toBe(
      normalizePackage("go", "example.com/m"),
    );
    // An inherited object key is not an alias.
    expect(normalizePackage("constructor", "Pkg")).toBe("constructor:pkg");
  });
});

describe("repoUrnFromUrl", () => {
  test("known hosts only", () => {
    expect(repoUrnFromUrl("https://github.com/Acme/Pay.git")).toBe("github:acme/pay");
    expect(repoUrnFromUrl("git@github.com:acme/pay.git")).toBe("github:acme/pay");
    expect(repoUrnFromUrl("https://gitlab.com/g/sub/proj")).toBe("gitlab:g/sub/proj");
    expect(repoUrnFromUrl("https://bitbucket.org/ws/repo")).toBe("bitbucket:ws/repo");
    expect(repoUrnFromUrl("https://ghe.corp.example/acme/pay")).toBeNull();
    expect(repoUrnFromUrl(42)).toBeNull();
    expect(repoUrnFromUrl("https://github.com/acme")).toBeNull();
    expect(repoUrnFromUrl("not a url")).toBeNull();
    // Inherited object keys are not providers.
    expect(repoUrnFromUrl("https://constructor/acme/pay")).toBeNull();
    // The scp-like form needs a user, a host without a slash, and a path.
    expect(repoUrnFromUrl("@github.com:acme/pay")).toBeNull();
    expect(repoUrnFromUrl("git@github.com")).toBeNull();
    expect(repoUrnFromUrl("git@:acme/pay")).toBeNull();
    expect(repoUrnFromUrl("git@github.com:")).toBeNull();
    expect(repoUrnFromUrl("git@github.com/x:acme/pay")).toBeNull();
    expect(repoUrnFromUrl("https://git@github.com/acme/pay")).toBe("github:acme/pay");
    expect(repoUrnFromUrl("https://github.com/acme/pay/")).toBe("github:acme/pay");
    expect(repoUrnFromUrl("https://github.com/acme/pay/tree/main")).toBe("github:acme/pay");
    expect(repoUrnFromUrl("https://github.com/acme/pay.git/tree/main")).toBe("github:acme/pay");
    expect(repoUrnFromUrl("https://github.com/acme/pay//tree")).toBe("github:acme/pay");
    expect(repoUrnFromUrl("https://gitlab.com/g/sub/proj.git")).toBe("gitlab:g/sub/proj");
    expect(repoUrnFromUrl("https://gitlab.com/g/proj.git/-/tree/main")).toBe("gitlab:g/proj");
    expect(repoUrnFromUrl("https://gitlab.com/g//proj")).toBeNull();
    expect(repoUrnFromUrl("https://github.com/acme/.git")).toBeNull();
    expect(repoUrnFromUrl("https://github.com/acme/pay/issues/5")).toBe("github:acme/pay");
    expect(repoUrnFromUrl("https://bitbucket.org/ws/repo/src/main/x")).toBe("bitbucket:ws/repo");
  });
});

describe("normalizeAdvisoryId", () => {
  test("upper-cases", () => {
    expect(normalizeAdvisoryId("cve-2024-1234")).toBe("CVE-2024-1234");
    expect(normalizeAdvisoryId("SNYK-JS-LODASH-1018905")).toBe("SNYK-JS-LODASH-1018905");
  });
});

describe("ecosystem aliases and scm urls", () => {
  test("package-manager names map to the registry ecosystem", () => {
    expect(normalizePackage("gomodules", "x/y")).toBe("go:x/y");
    expect(normalizePackage("golangdep", "x/y")).toBe("go:x/y");
    expect(normalizePackage("poetry", "My_Pkg")).toBe("pypi:my-pkg");
    expect(normalizePackage("pipenv", "My.Pkg")).toBe("pypi:my-pkg");
    expect(normalizePackage("gradle", "a:b")).toBe("maven:a:b");
    expect(normalizePackage("sbt", "a:b")).toBe("maven:a:b");
    expect(normalizePackage("bundler", "rails")).toBe("gem:rails");
    expect(normalizePackage("rubygems", "rails")).toBe("gem:rails");
  });
  test("scm:<vcs>: prefixes are stripped", () => {
    expect(repoUrnFromUrl("scm:git:git@github.com:acme/pay.git")).toBe("github:acme/pay");
    expect(repoUrnFromUrl("scm:git:https://github.com/acme/pay.git")).toBe("github:acme/pay");
  });
});

describe("parseForgeRepoUrn", () => {
  test("refuses a control, format or separator character, built from code points", () => {
    // U+202E bidi override, U+2066 bidi isolate, U+200B zero-width space, U+2028 line separator.
    for (const code of [0x202e, 0x2066, 0x200b, 0x2028]) {
      const ch = String.fromCodePoint(code);
      expect(parseForgeRepoUrn(`github:acme/pa${ch}y`)).toBeNull();
      expect(parseForgeRepoUrn(`${ch}github:acme/pay`)).toBeNull();
    }
    expect(parseForgeRepoUrn("github:acme/pay")).toBe("github:acme/pay");
  });
  test("accepts a forge URN and lower-cases it", () => {
    expect(parseForgeRepoUrn("github:acme/pay")).toBe("github:acme/pay");
    expect(parseForgeRepoUrn("GitHub:Acme/Pay")).toBe("github:acme/pay");
    expect(parseForgeRepoUrn("gitlab:g/sub/proj")).toBe("gitlab:g/sub/proj");
    expect(parseForgeRepoUrn("bitbucket:ws/repo")).toBe("bitbucket:ws/repo");
  });
  test("refuses a non-forge provider and a malformed id", () => {
    for (const bad of [
      "jenkins:x/y",
      "nope",
      ":a/b",
      "github:",
      "github:nope",
      "github:acme/pay.git",
      "github:acme/pay/",
      "github:acme//pay",
      "github:acme/pay/extra",
      "bitbucket:ws/repo/x",
      "gitlab:g/-/x",
      "github:acme/pay\n## x",
      "github:acme/pay\u007f",
    ]) {
      expect(parseForgeRepoUrn(bad)).toBeNull();
    }
  });
});

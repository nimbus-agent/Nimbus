import { describe, expect, test } from "bun:test";

import {
  normalizeAdvisoryId,
  normalizePackage,
  normalizeSeverity,
  normalizeStatus,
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
    expect(normalizePackage("rubygems", "Rails")).toBe("gem:rails");
    expect(normalizePackage("gomod", "Example.com/X")).toBe("go:example.com/x");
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
  });
});

describe("normalizeAdvisoryId", () => {
  test("upper-cases", () => {
    expect(normalizeAdvisoryId("cve-2024-1234")).toBe("CVE-2024-1234");
    expect(normalizeAdvisoryId("SNYK-JS-LODASH-1018905")).toBe("SNYK-JS-LODASH-1018905");
  });
});

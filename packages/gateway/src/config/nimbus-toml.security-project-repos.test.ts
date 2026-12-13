import { describe, expect, test } from "bun:test";
import { parseNimbusSecurityToml } from "./nimbus-toml.ts";

const table = (body: string) => `[security.project_repos]\n${body}\n`;

describe("[security.project_repos]", () => {
  test("parses [security.project_repos]", () => {
    expect(
      parseNimbusSecurityToml(table('"snyk:abc" = "github:acme/pay"')).securityProjectRepos,
    ).toEqual({ "snyk:abc": "github:acme/pay" });
  });

  test("normalizes the URN case", () => {
    expect(
      parseNimbusSecurityToml(table('"snyk:abc" = "github:Acme/Pay"')).securityProjectRepos,
    ).toEqual({ "snyk:abc": "github:acme/pay" });
  });

  test("rejects an invalid URN value", () => {
    expect(() => parseNimbusSecurityToml(table('"snyk:abc" = "nope"'))).toThrow(
      /security\.project_repos.*snyk:abc/,
    );
  });

  test("rejects a non-forge provider", () => {
    expect(() => parseNimbusSecurityToml(table('"sonarqube:x" = "jenkins:x"'))).toThrow(
      /security\.project_repos.*sonarqube:x/,
    );
  });

  test("absent table leaves the default empty", () => {
    expect(
      parseNimbusSecurityToml("[security]\nextended_patterns = true\n").securityProjectRepos,
    ).toEqual({});
  });
});

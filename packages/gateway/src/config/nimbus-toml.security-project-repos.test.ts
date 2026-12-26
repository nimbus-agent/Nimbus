import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { forgetLayeredConfigForTests } from "./layered-config.ts";
import { parseNimbusSecurityToml, readSecurityProjectRepos } from "./nimbus-toml.ts";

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

  async function withStderr<T>(fn: () => T): Promise<{ result: T; written: string }> {
    const orig = process.stderr.write.bind(process.stderr);
    let written = "";
    process.stderr.write = ((chunk: string | Uint8Array) => {
      written += String(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      return { result: fn(), written };
    } finally {
      process.stderr.write = orig;
    }
  }

  test("an invalid URN value is skipped and reported; the rest of [security] survives", async () => {
    const raw = [
      "[security]",
      "extended_patterns = true",
      "[[security.allowlist]]",
      'fingerprint = "aaaa1111"',
      "[security.project_repos]",
      '"snyk:abc" = "nope"',
      '"snyk:ok" = "github:acme/pay"',
    ].join("\n");
    const { result, written } = await withStderr(() => parseNimbusSecurityToml(raw));
    expect(result.securityProjectRepos).toEqual({ "snyk:ok": "github:acme/pay" });
    expect(result.extendedPatterns).toBe(true);
    expect(result.allowlistFingerprints).toEqual(["aaaa1111"]);
    expect(written).toContain("security.project_repos");
    expect(written).toContain("snyk:abc");
  });

  test("a non-forge provider is skipped and reported", async () => {
    const { result, written } = await withStderr(() =>
      parseNimbusSecurityToml(table('"sonarqube:x" = "jenkins:x"')),
    );
    expect(result.securityProjectRepos).toEqual({});
    expect(written).toMatch(/security\.project_repos.*sonarqube:x/);
  });

  test("a .git suffix, trailing slash or empty segment is skipped and reported", async () => {
    const body = [
      '"snyk:a" = "github:acme/pay.git"',
      '"snyk:b" = "github:acme/pay/"',
      '"snyk:c" = "github:acme//pay"',
      '"snyk:ok" = "github:acme/pay"',
    ].join("\n");
    const { result, written } = await withStderr(() => parseNimbusSecurityToml(table(body)));
    expect(result.securityProjectRepos).toEqual({ "snyk:ok": "github:acme/pay" });
    for (const k of ["snyk:a", "snyk:b", "snyk:c"]) expect(written).toContain(k);
  });

  test("an owner-less repo is skipped per entry, named in the message, and the rest survives", async () => {
    const body = [
      '"snyk:a" = "github:acme"',
      '"snyk:w" = "github:acme/my repo"',
      '"snyk:ok" = "github:acme/pay"',
    ].join("\n");
    const raw = `[security]\nextended_patterns = true\n[security.project_repos]\n${body}\n`;
    const { result, written } = await withStderr(() => parseNimbusSecurityToml(raw));
    expect(result.securityProjectRepos).toEqual({ "snyk:ok": "github:acme/pay" });
    expect(result.extendedPatterns).toBe(true);
    expect(written).toContain(
      "\"snyk:a\": 'github:acme' must be <forge>:<owner>/<repo>: an owner and a repo",
    );
    expect(written).toMatch(
      /"snyk:w": .github:acme\/my repo. must be <forge>:<owner>\/<repo>: an owner and a repo/,
    );
  });

  test("a value with a bidi or C1 character is refused, the message names that class, and the value is printed escaped", async () => {
    const bad = `github:acme/pa${String.fromCodePoint(0x202e)}y${String.fromCodePoint(0x85)}`;
    const body = [`"snyk:b" = "${bad}"`, '"snyk:ok" = "github:acme/pay"'].join("\n");
    const { result, written } = await withStderr(() => parseNimbusSecurityToml(table(body)));
    expect(result.securityProjectRepos).toEqual({ "snyk:ok": "github:acme/pay" });
    expect(written).toContain("control or invisible format characters");
    expect(written).toContain("pa\\u{202e}y\\u{85}");
    expect(/[\p{Cc}\p{Cf}]/u.test(written.replaceAll("\n", ""))).toBe(false);
  });

  test("absent table leaves the default empty", () => {
    expect(
      parseNimbusSecurityToml("[security]\nextended_patterns = true\n").securityProjectRepos,
    ).toEqual({});
  });
});

describe("readSecurityProjectRepos", () => {
  test("gives the table, an empty one without a file, and throws for a file it cannot read", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-project-repos-"));
    const file = join(dir, "nimbus.toml");
    try {
      expect(readSecurityProjectRepos(dir)).toEqual({});
      writeFileSync(file, table('"snyk:p1" = "github:acme/pay"'), "utf8");
      forgetLayeredConfigForTests(dir);
      expect(readSecurityProjectRepos(dir)).toEqual({ "snyk:p1": "github:acme/pay" });
      rmSync(file);
      mkdirSync(file);
      forgetLayeredConfigForTests(dir);
      expect(() => readSecurityProjectRepos(dir)).toThrow("could not read");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

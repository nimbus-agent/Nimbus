import { describe, expect, test } from "bun:test";
import { OWNER_WRITE_USAGE } from "../commands/cost-owner-write.ts";
import { HELP_TEXT } from "../commands/help.ts";
import { commandUsageText } from "./command-help.ts";
import { CLI_REFERENCE_URL, ENV_REFERENCE_URL, SANDBOX_ASYMMETRY_URL } from "./docs-links.ts";

// A released binary comes with no `docs/` and no `packages/` folder. Help that names one sends the
// reader to a file they do not have (found 2026-12-23 on the v12.18.0 Windows build).
const SOURCE_ONLY = /(^|[^/\w.-])(docs|packages)\/[\w./-]+\.(md|ts)/;

describe("references a person can open without a source checkout", () => {
  test("each address is the document on the web", () => {
    for (const url of [CLI_REFERENCE_URL, ENV_REFERENCE_URL, SANDBOX_ASYMMETRY_URL]) {
      expect(url.startsWith("https://github.com/nimbus-agent/Nimbus/blob/main/docs/")).toBe(true);
    }
    expect(ENV_REFERENCE_URL.endsWith("/cli-reference.md#environment-variables")).toBe(true);
    expect(SANDBOX_ASYMMETRY_URL.endsWith("/sandbox.md#platform-asymmetry")).toBe(true);
  });

  test("nimbus help ends with the address, not a repository path", () => {
    expect(HELP_TEXT.trimEnd().endsWith(`Full reference: ${CLI_REFERENCE_URL}`)).toBe(true);
    expect(SOURCE_ONLY.test(HELP_TEXT)).toBe(false);
  });

  test("the usage of a command, and of the cost writes, name the address too", () => {
    for (const text of [commandUsageText("tail"), commandUsageText("status"), OWNER_WRITE_USAGE]) {
      expect(text).toContain(CLI_REFERENCE_URL);
      expect(SOURCE_ONLY.test(text)).toBe(false);
    }
  });

  test("the pattern does find a repository path, and leaves the web address alone", () => {
    expect(SOURCE_ONLY.test("Full reference: docs/cli-reference.md")).toBe(true);
    expect(SOURCE_ONLY.test("(see packages/gateway/src/config.ts and more)")).toBe(true);
    expect(SOURCE_ONLY.test(`Full reference: ${CLI_REFERENCE_URL}`)).toBe(false);
  });
});

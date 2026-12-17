// packages/gateway/src/connectors/connector-writes/security-reason-enums.test.ts
// Drift test: the reason enums `security-reversibility.ts` mirrors by hand equal the enum literals in
// the INSTALLED `@nimbus-dev/connectors` package. The two tool files are read as TEXT (never imported
// or run); a literal that can no longer be found fails the test, so a moved or renamed enum is loud.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";
import { installedConnectorsPackageRoot } from "../testing/connector-write-registrations.ts";
import { GITGUARDIAN_IGNORE_REASONS, SEMGREP_REASONS } from "./security-reversibility.ts";

function toolSource(connector: string, file: string): string {
  const path = join(installedConnectorsPackageRoot(), "connectors", connector, "src", file);
  return stripComments(readFileSync(path, "utf8"));
}

/** The string members of `const <name> = [ ... ] as const`, or a thrown error naming what is missing. */
function enumLiteral(source: string, name: string, where: string): string[] {
  const m = new RegExp(String.raw`\bconst\s+${name}\s*=\s*\[([^\]]*)\]\s*as\s+const\b`).exec(
    source,
  );
  if (m === null) throw new Error(`${where}: \`const ${name} = [...] as const\` not found`);
  const body = m[1] ?? "";
  const members = [...body.matchAll(/"([^"]*)"/g)].map((x) => x[1] ?? "");
  // Every entry must be a plain string literal: anything else (a spread, a name) is drift too.
  const rest = body.replaceAll(/"[^"]*"/g, "").replaceAll(/[\s,]/g, "");
  if (rest !== "" || members.length === 0) {
    throw new Error(`${where}: \`${name}\` is no longer a list of string literals`);
  }
  return members;
}

const sorted = (xs: Iterable<string>): string[] => [...xs].sort((a, b) => a.localeCompare(b));

describe("the mirrored triage reason enums match the installed connectors", () => {
  test("Semgrep `reason`: SEMGREP_REASONS equals REASONS in semgrep/src/triage.ts", () => {
    const src = toolSource("semgrep", "triage.ts");
    expect(src).toMatch(/\breason\s*:\s*z\s*\.\s*enum\s*\(\s*REASONS\s*\)/);
    expect(sorted(SEMGREP_REASONS)).toEqual(
      sorted(enumLiteral(src, "REASONS", "semgrep triage.ts")),
    );
  });

  test("GitGuardian `ignore_reason`: GITGUARDIAN_IGNORE_REASONS equals IGNORE_REASONS in gitguardian/src/status.ts", () => {
    const src = toolSource("gitguardian", "status.ts");
    expect(src).toMatch(/\bignore_reason\s*:\s*z\s*\.\s*enum\s*\(\s*IGNORE_REASONS\s*\)/);
    expect(sorted(GITGUARDIAN_IGNORE_REASONS)).toEqual(
      sorted(enumLiteral(src, "IGNORE_REASONS", "gitguardian status.ts")),
    );
  });

  test("the reader fails loudly when the enum is gone or no longer literal", () => {
    expect(() => enumLiteral("const OTHER = [] as const;", "REASONS", "x")).toThrow("not found");
    expect(() => enumLiteral('const REASONS = [...A, "b"] as const;', "REASONS", "x")).toThrow(
      "no longer a list",
    );
    expect(enumLiteral('const REASONS = ["a", "b",] as const;', "REASONS", "x")).toEqual([
      "a",
      "b",
    ]);
  });
});

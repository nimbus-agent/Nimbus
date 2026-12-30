import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { auditStatusDrift } from "./check-status-drift.ts";

const ROUTES = ["POST /v1/a", "POST /v1/b"];
const roots: string[] = [];

/** A repository whose invariant document is an index with one page per invariant. */
function splitRepo(over: Record<string, string | undefined> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "nimbus-split-docs-"));
  roots.push(root);
  const back = "Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).";
  const files: Record<string, string | undefined> = {
    "packages/gateway/src/index/local-index.ts": "export const CURRENT_SCHEMA_VERSION = 7;\n",
    "packages/gateway/src/security-invariants/i07-a.test.ts": 'describe("I7 a", () => {});\n',
    "packages/gateway/src/security-invariants/i13-b.test.ts": 'describe("I13 b", () => {});\n',
    "packages/ui/src-tauri/src/gateway_bridge_tests.rs": "assert_eq!(ALLOWED_METHODS.len(), 9);\n",
    "packages/gateway/src/ipc/http-write-routes/allowlist.ts": [
      'const ROUTE_A = "POST /v1/a";',
      'const ROUTE_B = "POST /v1/b";',
      "export const WRITE_ROUTE_ALLOWLIST: readonly string[] = Object.freeze([ROUTE_A, ROUTE_B]);",
      "",
    ].join("\n"),
    "docs/cli/gateway.md": `**Write endpoints**\n${ROUTES.join("\n")}\n\nAll read endpoints\n`,
    "docs/cli/ci-cd.md": "# CI\n",
    ".claude/commands/nimbus-http-write-surface.md": `WRITE_ROUTE_ALLOWLIST = Object.freeze([${ROUTES.join(", ")}])\n`,
    ".claude/commands/nimbus-federation-identity.md": "# Federation\n",
    "CLAUDE.md": "Invariants I1–I13; schema V7\n",
    "GEMINI.md": "Invariants I1–I13; schema V7\n",
    "docs/architecture.md": "# Architecture\n",
    "docs/SECURITY-INVARIANTS.md":
      "# Nimbus Security Invariants\n\n| I7 | [a](./security-invariants/i07-a.md) |\n| I13 | [b](./security-invariants/i13-b.md) |\n",
    "docs/security-invariants/i07-a.md": `# I7 — a\n\n${back}\n\n9, the current \`allowlist_exact_size\`.\n`,
    "docs/security-invariants/i13-b.md": `# I13 — b\n\n${back}\n\n${ROUTES.join(", ")}\n`,
    ...over,
  };
  for (const [path, text] of Object.entries(files)) {
    if (text === undefined) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("auditStatusDrift over an invariant document split into pages", () => {
  const page = (n: string, body: string): string =>
    `# ${n}\n\nPart of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).\n\n${body}\n`;

  test("passes when the pages agree with the code", () => {
    expect(auditStatusDrift(splitRepo()).errors).toEqual([]);
  });

  test("a stale allowlist size on a page", () => {
    const stale = page("I7 — a", "8, the current `allowlist_exact_size`.");
    const { errors } = auditStatusDrift(splitRepo({ "docs/security-invariants/i07-a.md": stale }));
    expect(errors.join("\n")).toContain('"the current allowlist_exact_size" is 8');
  });

  test("a stale range on a page", () => {
    const stale = page("I7 — a", "The invariants I1–I12 hold.");
    const { errors } = auditStatusDrift(splitRepo({ "docs/security-invariants/i07-a.md": stale }));
    expect(errors.join("\n")).toContain("I12");
  });

  test("a route named only on another page is missing from the I13 page", () => {
    const { errors } = auditStatusDrift(
      splitRepo({
        "docs/security-invariants/i07-a.md": page("I7 — a", "See POST /v1/b."),
        "docs/security-invariants/i13-b.md": page("I13 — b", "POST /v1/a"),
      }),
    );
    expect(errors.join("\n")).toContain("missing from the enumeration: POST /v1/b");
  });

  test("the highest invariant has no page", () => {
    const { errors } = auditStatusDrift(
      splitRepo({
        "docs/SECURITY-INVARIANTS.md":
          "# Nimbus Security Invariants\n\n| I7 | [a](./security-invariants/i07-a.md) |\n",
        "docs/security-invariants/i13-b.md": undefined,
      }),
    );
    expect(errors.join("\n")).toContain('highest "I7" heading');
  });

  test("a page the index names is gone", () => {
    const { errors } = auditStatusDrift(
      splitRepo({ "docs/security-invariants/i13-b.md": undefined }),
    );
    expect(errors.join("\n")).toContain(
      "links to docs/security-invariants/i13-b.md, which does not exist",
    );
  });

  test("the whole folder is gone", () => {
    const { errors } = auditStatusDrift(
      splitRepo({
        "docs/security-invariants/i07-a.md": undefined,
        "docs/security-invariants/i13-b.md": undefined,
      }),
    );
    expect(errors.join("\n")).toContain("docs/security-invariants holds no page");
  });
});

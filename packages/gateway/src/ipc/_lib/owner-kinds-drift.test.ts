import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "../../../../../scripts/structure-audit/lib.ts";

/**
 * The drift guard for I63: the owner read/write split lives in ONE place, `owner-kinds.ts`. A local
 * copy of "`cli` or `ui`" (a two-element list or `Set`, an inline pair of comparisons, or a `case`
 * fall-through) would decide
 * `editor` on its own and bypass the split, so none may remain outside the three files that define
 * the kinds and their tables. A `["cli"]`-only list is narrower than the owner set and is allowed.
 */
const SRC = join(import.meta.dir, "..", "..");

const ALLOWED: ReadonlySet<string> = new Set([
  "ipc/_lib/owner-kinds.ts",
  "ipc/server/client-kind.ts",
  "mcp-sink/capture-client-policy.ts",
]);

const OWNER_PAIR_PATTERNS: readonly RegExp[] = [
  /\[\s*"(cli|ui)"\s*,\s*"(?!\1)(cli|ui)"\s*\]/,
  /[A-Za-z]*[kK]ind\s*!==?\s*"(cli|ui)"\s*&&\s*[\w.?]*[kK]ind\s*!==?\s*"(cli|ui)"/,
  /[A-Za-z]*[kK]ind\s*===?\s*"(cli|ui)"\s*\|\|\s*[\w.?]*[kK]ind\s*===?\s*"(cli|ui)"/,
  // A `switch` that lets `cli` fall through to `ui` (either order) is the same pair.
  /case\s+"(cli|ui)"\s*:\s*case\s+"(?!\1)(cli|ui)"\s*:/,
];

function holdsOwnerPair(source: string): boolean {
  return OWNER_PAIR_PATTERNS.some((re) => re.test(source));
}

function sourceFiles(): string[] {
  return readdirSync(SRC, { recursive: true })
    .map((p) => String(p).replaceAll("\\", "/"))
    .filter((p) => p.endsWith(".ts") && !p.endsWith(".test.ts"));
}

describe("I63 drift guard: no local owner-kind set outside owner-kinds.ts", () => {
  test("every pattern catches each spelling of the pair, and none catches a cli-only list", () => {
    const pairs = [
      'new Set<ClientKind>(["cli", "ui"])',
      '["ui", "cli"]',
      'ctx.clientKind !== "cli" && ctx.clientKind !== "ui"',
      'if (kind === "cli" || kind === "ui")',
      'deps.callerKind !== "ui" && deps.callerKind !== "cli"',
      'from.kind === "cli" || from.kind === "ui"',
      'x?.kind === "cli" || x?.kind === "ui"',
      'x?.callerKind !== "ui" && x?.callerKind !== "cli"',
      'case "cli":\n    case "ui":',
      'case "ui": case "cli":',
    ];
    for (const line of pairs) expect(holdsOwnerPair(line), line).toBe(true);
    const [list, negative, positive, fallThrough] = OWNER_PAIR_PATTERNS;
    expect(list?.test(pairs[0] ?? "")).toBe(true);
    expect(list?.test(pairs[1] ?? "")).toBe(true);
    expect(negative?.test(pairs[2] ?? "")).toBe(true);
    expect(positive?.test(pairs[3] ?? "")).toBe(true);
    expect(fallThrough?.test(pairs[8] ?? "")).toBe(true);
    expect(fallThrough?.test(pairs[9] ?? "")).toBe(true);
    for (const re of OWNER_PAIR_PATTERNS) {
      expect(re.test('["cli"]'), String(re)).toBe(false);
      expect(re.test('["cli", "cli"]'), String(re)).toBe(false);
      expect(re.test('kind === "cli"'), String(re)).toBe(false);
      // A single `case "cli":`, and a `cli` case that returns before `ui`, are not the pair.
      expect(re.test('switch (kind) {\n  case "cli":\n    return true;\n}'), String(re)).toBe(
        false,
      );
      expect(re.test('case "cli":\n    return 1;\n  case "ui":'), String(re)).toBe(false);
    }
  });

  test("a pair in a comment is not code", () => {
    expect(
      holdsOwnerPair(stripComments('// kind === "cli" || kind === "ui"\n/* ["cli", "ui"] */')),
    ).toBe(false);
  });

  test("no gateway source file outside the three owners holds the pair", () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(100);
    for (const f of ALLOWED) expect(files, f).toContain(f);
    const offenders = files.filter(
      (f) => !ALLOWED.has(f) && holdsOwnerPair(stripComments(readFileSync(join(SRC, f), "utf8"))),
    );
    expect(offenders, `local owner-kind sets: ${offenders.join(", ")}`).toEqual([]);
  });
});

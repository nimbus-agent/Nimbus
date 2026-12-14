import { describe, expect, test } from "bun:test";
import type { FileEntry } from "./_shared.ts";
import { checkPdfExtractRoleConfinement } from "./pdf-extract-role.ts";

const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });
const LAYOUT = "packages/gateway/src/platform/runtime-layout.ts";
const RUNNER = "packages/gateway/src/clips/pdf/pdf-extract-runner.ts";
const OTHER = "packages/gateway/src/clips/pdf/clip-pdf-service.ts";

describe("D33(e): the __nimbus-pdf-extract role is named only by the layout and spawned only by the runner", () => {
  test("the control: the layout's literal and the runner's selfSpawn are clean", () => {
    expect(
      checkPdfExtractRoleConfinement([
        file(LAYOUT, 'export const R = { pdf: "__nimbus-pdf-extract" };'),
        file(RUNNER, 'const { command } = selfSpawn("pdf", args, layout);'),
      ]),
    ).toEqual([]);
  });

  test("FAILS on the literal anywhere else, the runner included", () => {
    for (const where of [OTHER, RUNNER, "packages/gateway/src/index.ts"]) {
      const v = checkPdfExtractRoleConfinement([
        file(where, 'if (s === "__nimbus-pdf-extract") {}'),
      ]);
      expect(v.map((e) => [e.rule, e.file, e.line])).toEqual([
        ["pdf-extract-role-confined", where, 1],
      ]);
    }
  });

  test.each([
    ["double quotes", 'selfSpawn("pdf", [])'],
    ["single quotes", "selfSpawn('pdf', [])"],
    ["a template literal", "selfSpawn(`pdf`, [])"],
    ["whitespace", 'selfSpawn ( "pdf", [])'],
  ])("FAILS on selfSpawn with %s outside the runner", (_n, src) => {
    expect(checkPdfExtractRoleConfinement([file(OTHER, src)])).toHaveLength(1);
  });

  test("a comment, a test file and a file outside the gateway do not count", () => {
    expect(
      checkPdfExtractRoleConfinement([
        file(OTHER, '// the `__nimbus-pdf-extract` child; selfSpawn("pdf")'),
        file(`${OTHER.slice(0, -3)}.test.ts`, 'selfSpawn("pdf", []);'),
        file("packages/cli/src/x.ts", 'const s = "__nimbus-pdf-extract";'),
      ]),
    ).toEqual([]);
  });
});

import { describe, expect, test } from "bun:test";

import { iterateSourceFiles } from "../lib.ts";
import type { FileEntry } from "./_shared.ts";
import { checkHandshakeRoleConfinement } from "./extension-handshake.ts";

const SRC = "packages/gateway/src/";
const LAYOUT = `${SRC}platform/runtime-layout.ts`;
const SPEC = `${SRC}extensions/handshake-spec.ts`;
const RUNTIME = `${SRC}extensions/extension-runtime.ts`;
const EVAL_SPEC = `${SRC}extensions/eval/eval-spawn-spec.ts`;
const LAUNCH = `${SRC}extensions/extension-launch-command.ts`;
const file = (relPath: string, contents: string): FileEntry => ({ relPath, contents });

describe("D33(d) — the __nimbus-handshake role and its wrapper are confined", () => {
  test("allows the literal in runtime-layout.ts, selfSpawn(handshake) in handshake-spec.ts and the wrapper's two callers", () => {
    expect(
      checkHandshakeRoleConfinement([
        file(LAYOUT, 'export const R = { handshake: "__nimbus-handshake" };'),
        file(
          SPEC,
          'export function wrapHandshakeSpec(s) { return selfSpawn("handshake", [s.command]); }',
        ),
        file(
          RUNTIME,
          'import { wrapHandshakeSpec } from "./handshake-spec.ts"; wrapHandshakeSpec(s, o);',
        ),
        file(
          EVAL_SPEC,
          'import { wrapHandshakeSpec } from "../handshake-spec.ts"; wrapHandshakeSpec(s, o);',
        ),
      ]),
    ).toEqual([]);
  });

  test("FAILS on the literal in any other gateway file, handshake-spec.ts included", () => {
    const v = checkHandshakeRoleConfinement([
      file(`${SRC}index.ts`, 'if (s === "__nimbus-handshake") {}'),
      file(SPEC, 'const s = "__nimbus-handshake";'),
    ]);
    expect(v).toHaveLength(2);
    expect(v.map((e) => e.file).sort()).toEqual([SPEC, `${SRC}index.ts`].sort());
    expect(v.every((e) => e.rule === "handshake-role-confined" && e.line === 1)).toBe(true);
  });

  test.each([
    ["double quotes", 'selfSpawn("handshake", [p])'],
    ["single quotes", "selfSpawn('handshake', [p])"],
    ["a template literal", "selfSpawn(`handshake`, [p])"],
    ["inner whitespace", 'selfSpawn( "handshake", [p])'],
    ["a comment before the paren", 'selfSpawn /* note */ ("handshake", [p])'],
  ])("FAILS on selfSpawn with %s outside handshake-spec.ts", (_n, src) => {
    expect(checkHandshakeRoleConfinement([file(`${SRC}index.ts`, src)])).toHaveLength(1);
    expect(checkHandshakeRoleConfinement([file(RUNTIME, src)])).toHaveLength(1);
  });

  test("FAILS on an aliased import of wrapHandshakeSpec in a fourth file", () => {
    const v = checkHandshakeRoleConfinement([
      file(LAUNCH, 'import { wrapHandshakeSpec as w } from "./handshake-spec.ts";\nw(s, o);'),
    ]);
    expect(v).toHaveLength(1);
    expect(v[0]?.rule).toBe("handshake-role-confined");
    expect(v[0]?.line).toBe(1);
  });

  test("matches wrapHandshakeSpec as a word, outside strings and comments", () => {
    expect(
      checkHandshakeRoleConfinement([
        file(`${SRC}a.ts`, 'const k = "wrapHandshakeSpec"; // wrapHandshakeSpec'),
        file(`${SRC}b.ts`, "const wrapHandshakeSpecs = 1; const xwrapHandshakeSpec = 2;"),
      ]),
    ).toEqual([]);
  });

  test("does not match a comment, a test file, a non-gateway file, or another role", () => {
    expect(
      checkHandshakeRoleConfinement([
        file(`${SRC}x.ts`, '// __nimbus-handshake\nselfSpawn("sandbox", [p]);'),
        file(
          `${SRC}y.test.ts`,
          'selfSpawn("handshake", []); "__nimbus-handshake"; wrapHandshakeSpec(s, o);',
        ),
        file("scripts/z.ts", '"__nimbus-handshake"; wrapHandshakeSpec(s, o);'),
      ]),
    ).toEqual([]);
  });

  test("the real tree is clean, and the scan reaches the sanctioned module", async () => {
    const files: FileEntry[] = [];
    for await (const f of iterateSourceFiles())
      files.push({ relPath: f.relPath, contents: f.contents });
    expect(files.some((f) => f.relPath === SPEC)).toBe(true);
    expect(checkHandshakeRoleConfinement(files)).toEqual([]);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { runCruise } from "./check-boundaries.ts";
import { REPO_ROOT } from "./lib.ts";

/**
 * A local `tauri build` (the documented desktop dev flow: `desktop:stage --dev` then `tauri build`)
 * leaves git-ignored Cargo output under `packages/ui/src-tauri/target/`, including generated
 * `tauri-codegen-assets/*.js` that dependency-cruiser cannot parse. The repo's own config must keep
 * that build output out of the cruise, or `audit:boundaries` fails on every developer machine that
 * built the app once.
 */
describe("audit:boundaries skips Cargo build output", () => {
  let fixture: string;

  beforeEach(() => {
    fixture = mkdtempSync(join(tmpdir(), "boundaries-target-"));
    copyFileSync(
      join(REPO_ROOT, ".dependency-cruiser.cjs"),
      join(fixture, ".dependency-cruiser.cjs"),
    );
    copyFileSync(join(REPO_ROOT, "tsconfig.base.json"), join(fixture, "tsconfig.base.json"));
    const files: Record<string, string> = {
      "packages/ui/src/a.ts": 'import { b } from "./b.ts";\nexport const a: number = b;\n',
      "packages/ui/src/b.ts": "export const b = 1;\n",
      // A SOURCE dir named target elsewhere is still audited: the exclude is anchored.
      "packages/ui/src/target/c.ts": 'import { b } from "../b.ts";\nexport const c: number = b;\n',
      // Where the real generated asset sits (the real one is compressed bytes with a .js name).
      "packages/ui/src-tauri/target/release/build/nimbus-desktop-0/out/tauri-codegen-assets/x.js":
        "export const s = `\\u{zz}`;\n",
    };
    for (const [rel, body] of Object.entries(files)) {
      const full = join(fixture, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, body);
    }
  });

  afterEach(() => {
    rmSync(fixture, { recursive: true, force: true });
  });

  test("a file under src-tauri/target is never cruised; a source dir named target is", () => {
    const run = runCruise(REPO_ROOT, {
      cwd: fixture,
      config: ".dependency-cruiser.cjs",
      targets: ["packages"],
    });
    if (!run.ok) throw new Error(run.error);
    const sources = run.result.modules.map((m) => m.source).sort();
    expect(sources).toEqual([
      "packages/ui/src/a.ts",
      "packages/ui/src/b.ts",
      "packages/ui/src/target/c.ts",
    ]);
  }, 60_000);
});

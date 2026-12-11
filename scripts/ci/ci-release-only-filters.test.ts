import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * release-please's PR rewrites `packages/ui/src-tauri/tauri.conf.json`, `packages/ui/package.json`
 * and the root `package.json` (`.release-please-config.json`), all of which match the `rust` and
 * `desktop-stage` path filters in `.github/workflows/ci.yml`. Without the release-only signal a
 * version bump ran the Rust and desktop-stage PR jobs every time, undoing the release fast path
 * (`scripts/ci/release-only-diff.ts`). `code-changed` already honours that signal; these two must
 * too, and the PR aggregator must still count their skip as passing.
 */

const CI = readFileSync(
  join(import.meta.dir, "..", "..", ".github", "workflows", "ci.yml"),
  "utf8",
);

const RELEASE_ONLY_GATED = (output: string): RegExp =>
  new RegExp(
    String.raw`^      ${output}: \$\{\{ steps\.release-only\.outputs\.release-only != 'true' && steps\.changes\.outputs\.${output} \|\| 'false' \}\}$`,
    "m",
  );

describe("ci.yml path filters honour the release-only fast path", () => {
  test("the gate pattern matches code-changed, the output that already honoured it", () => {
    expect(CI).toMatch(RELEASE_ONLY_GATED("code-changed"));
  });

  for (const output of ["rust", "desktop-stage"]) {
    test(`filter output \`${output}\` is forced false for a release-only PR`, () => {
      expect(CI).toMatch(RELEASE_ONLY_GATED(output));
    });
  }

  test("the paths that release-please rewrites still match the rust and desktop-stage filters", () => {
    // If they ever stop matching, the gating above is moot but harmless; this pins why it exists.
    expect(CI).toContain("rust=$(grep -qE '^packages/ui/src-tauri/'");
    expect(CI).toMatch(
      /desktop-stage=\$\(grep -qE '\^\(.*\|package\\\.json\$\|packages\/ui\/src-tauri\//,
    );
  });

  test("pr-quality-required counts a skipped gate as passing", () => {
    const aggregator = CI.slice(CI.indexOf("  pr-quality-required:"));
    expect(aggregator).toContain("- pr-quality-rust");
    expect(aggregator).toContain("- pr-quality-desktop-stage");
    expect(aggregator).toContain("success|skipped) ;;");
  });
});

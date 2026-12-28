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

/** The pattern `ci.yml` gives `grep -qE` for one output, read out of the workflow. */
function pathFilter(output: string): RegExp {
  const found = new RegExp(`echo "${output}=\\$\\(grep -qE '([^']+)'`).exec(CI)?.[1];
  if (found === undefined) throw new Error(`ci.yml has no path filter for ${output}`);
  return new RegExp(found);
}

describe("ci.yml path filters", () => {
  const BOTH = [
    "packages/ui/src-tauri/Cargo.toml",
    // What release-please rewrites; the release-only signal below is why that costs nothing.
    "packages/ui/src-tauri/tauri.conf.json",
    "rust-toolchain.toml",
    ".github/actions/setup-rust-toolchain/action.yml",
    ".github/workflows/ci.yml",
  ];
  const RUST_ONLY = [".github/actions/setup-rust-tauri/action.yml"];
  const STAGE_ONLY = [
    "package.json",
    "scripts/desktop/stage-desktop-sidecars.ts",
    "scripts/copy-vec0-sidecar.ts",
    ".github/workflows/release-desktop.yml",
  ];
  const NEITHER = [
    "packages/gateway/src/index.ts",
    "packages/ui/package.json",
    "docs/rust-toolchain.toml.md",
    ".github/workflows/ci.yml.md",
  ];

  test.each([
    ["rust", [...BOTH, ...RUST_ONLY], [...STAGE_ONLY, ...NEITHER]],
    ["desktop-stage", [...BOTH, ...STAGE_ONLY], [...RUST_ONLY, ...NEITHER]],
  ])("%s runs for what its job reads, and for nothing else", (output, wanted, unwanted) => {
    const filter = pathFilter(output);
    expect([...wanted, ...unwanted].filter((path) => filter.test(path))).toEqual(wanted);
  });

  test("an unknown list of changed files runs both jobs", () => {
    const unknown = CI.slice(CI.indexOf('if [[ -z "$CHANGED" ]]; then'));
    const first = unknown.slice(0, unknown.indexOf("else"));
    expect(first).toContain('echo "rust=true"');
    expect(first).toContain('echo "desktop-stage=true"');
  });
});

describe("ci.yml path filters honour the release-only fast path", () => {
  test("the gate pattern matches code-changed, the output that already honoured it", () => {
    expect(CI).toMatch(RELEASE_ONLY_GATED("code-changed"));
  });

  for (const output of ["rust", "desktop-stage"]) {
    test(`filter output \`${output}\` is forced false for a release-only PR`, () => {
      expect(CI).toMatch(RELEASE_ONLY_GATED(output));
    });
  }

  test("pr-quality-required counts a skipped gate as passing", () => {
    const aggregator = CI.slice(CI.indexOf("  pr-quality-required:"));
    expect(aggregator).toContain("- pr-quality-rust");
    expect(aggregator).toContain("- pr-quality-desktop-stage");
    expect(aggregator).toContain("success|skipped) ;;");
  });
});

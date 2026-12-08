/**
 * Phase 9 slice 3d, F9: ONE parity check over the three writers of the PATH block (R-PATH):
 *   - the desktop app, `packages/ui/src-tauri/src/cli_link_rc.rs` (the source of truth),
 *   - `scripts/install/unix/install.sh` on macOS,
 *   - the `.pkg` postinstall written by `scripts/package-macos-installer.sh`.
 *
 * The marker lines, the block text, the zsh predicate and the case tables (`rc_targets` and
 * `has_marker` asserts in `cli_link_parse_tests.rs`, which `cargo test` holds to the Rust) are
 * read from the Rust source; both shell writers are then RUN against every case in a temp HOME.
 * A drift in any of the three fails here. install.sh's macOS branch is reached on any host by a
 * PATH-injected fake `uname` that answers `Darwin`.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  extractPkgScript,
  HOST_PATH,
  installerEnv,
  makeShFixture,
  PKG_BUILDER,
  removeShFixtures,
  runSh,
  SH_TEST_TIMEOUT_MS,
  type ShFixture,
  writeExecutable,
} from "./sh-fixture.ts";

const isWindows = process.platform === "win32";
const TAURI_SRC = join("packages", "ui", "src-tauri", "src");
const rcRs = readFileSync(join(TAURI_SRC, "cli_link_rc.rs"), "utf8");
const rcTestsRs = readFileSync(join(TAURI_SRC, "cli_link_parse_tests.rs"), "utf8");

afterAll(removeShFixtures);

/** A Rust string literal's body with its escapes (`\n`, `\r`, `\"`, `\\`, `\'`) undone. */
const RUST_ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t" };
function unescapeRust(body: string): string {
  return body.replace(/\\(.)/g, (_, c: string) => RUST_ESCAPES[c] ?? c);
}

function rustConst(name: string): string {
  const m = rcRs.match(new RegExp(`pub const ${name}: &str = "((?:[^"\\\\]|\\\\.)*)";`));
  if (!m?.[1]) throw new Error(`cli_link_rc.rs: no &str const ${name}`);
  return unescapeRust(m[1]);
}

function rustStrList(text: string): string[] {
  return [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => unescapeRust(m[1] ?? ""));
}

const PATH_BEGIN = rustConst("PATH_BEGIN");
const PATH_END = rustConst("PATH_END");
const RC_FALLBACK = rustConst("RC_FALLBACK");
const RC_CANDIDATES = rustStrList(
  rcRs.match(/pub const RC_CANDIDATES: \[&str; 3\] = \[([^\]]*)\]/)?.[1] ?? "",
);

/** `path_block`'s format string, expanded the way the Rust expands it. */
function rustPathBlock(localBin: string): string {
  const fmt = rcRs.match(/pub fn path_block[\s\S]*?format!\(\s*"((?:[^"\\]|\\.)*)"/)?.[1];
  if (!fmt) throw new Error("cli_link_rc.rs: path_block has no format! string");
  return unescapeRust(fmt)
    .replace("{PATH_BEGIN}", PATH_BEGIN)
    .replace("{PATH_END}", PATH_END)
    .replace("{}", localBin);
}

interface RcCase {
  existing: string[];
  /** `""` stands for the Rust's `None`, which the Rust treats exactly as `Some("")`. */
  shell: string;
  expected: string[];
}

/** The Rust test's `let <name> = Some("<shell>");` bindings, plus `None` (run as `""`). */
function rustShellBindings(): Record<string, string> {
  const out: Record<string, string> = { None: "" };
  for (const m of rcTestsRs.matchAll(/let (\w+) = Some\("((?:[^"\\]|\\.)*)"\);/g)) {
    if (m[1]) out[m[1]] = unescapeRust(m[2] ?? "");
  }
  return out;
}

/** Every `assert_eq!(rc_targets(&[…], shell), […])` in the Rust tests. */
function rustRcCases(): RcCase[] {
  const shells = rustShellBindings();
  const re =
    /assert_eq!\(\s*rc_targets\(&\[([^\]]*)\],\s*(\w+|Some\("([^"]*)"\))\),\s*\[([^\]]*)\]\s*\)/g;
  return [...rcTestsRs.matchAll(re)].map((m) => {
    const shell = m[3] ?? shells[m[2] ?? ""];
    if (shell === undefined) throw new Error(`cli_link_parse_tests.rs: unbound shell ${m[2]}`);
    return { existing: rustStrList(m[1] ?? ""), shell, expected: rustStrList(m[4] ?? "") };
  });
}

/** Every `assert!(has_marker("…"))` / `assert!(!has_marker("…"))` with a plain literal. */
function rustMarkerCases(): Array<{ text: string; marked: boolean }> {
  const re = /assert!\((!?)has_marker\("((?:[^"\\]|\\.)*)"\)\);/g;
  return [...rcTestsRs.matchAll(re)].map((m) => ({
    marked: m[1] === "",
    text: unescapeRust(m[2] ?? ""),
  }));
}

type RunWriter = (f: ShFixture, shell: string) => void;

/** install.sh `--yes --local` with `uname` answering Darwin. */
const runInstallSh: RunWriter = (f, shell) => {
  const fakeBin = join(f.work, "fake-bin");
  const env = installerEnv(f, {
    SHELL: shell,
    PATH: `${fakeBin}:${HOST_PATH}`,
  });
  const r = runSh(join(f.stage, "install.sh"), ["--yes", "--local"], env);
  if (r.exitCode !== 0) throw new Error(`install.sh exited ${r.exitCode}: ${r.stderr}`);
};

/** The `.pkg` postinstall, extracted from package-macos-installer.sh. */
const runPostinstall: RunWriter = (f, shell) => {
  const script = join(f.stage, "postinstall");
  const r = runSh(script, [], installerEnv(f, { SHELL: shell }));
  if (r.exitCode !== 0) throw new Error(`postinstall exited ${r.exitCode}: ${r.stderr}`);
};

async function prepare(withBinaries: boolean): Promise<ShFixture> {
  const f = await makeShFixture(withBinaries);
  const fakeBin = join(f.work, "fake-bin");
  await mkdir(fakeBin, { recursive: true });
  await writeExecutable(
    join(fakeBin, "uname"),
    '#!/bin/sh\ncase "$1" in -m) echo arm64 ;; *) echo Darwin ;; esac\n',
  );
  await writeFile(
    join(f.stage, "postinstall"),
    extractPkgScript(readFileSync(PKG_BUILDER, "utf8"), "postinstall"),
  );
  return f;
}

const WRITERS: Array<[string, boolean, RunWriter]> = [
  ["install.sh (macOS)", true, runInstallSh],
  [".pkg postinstall", false, runPostinstall],
];

describe("the Rust source of truth parses", () => {
  test("markers, block, candidates and the zsh predicate are what this test expects to read", () => {
    expect(PATH_BEGIN).toBe("# >>> nimbus PATH >>>");
    expect(PATH_END).toBe("# <<< nimbus PATH <<<");
    expect(RC_CANDIDATES).toEqual([".zshrc", ".bash_profile", ".bashrc"]);
    expect(RC_FALLBACK).toBe(".profile");
    expect(rustPathBlock("/h/.local/bin")).toBe(
      `${PATH_BEGIN}\nexport PATH="/h/.local/bin:$PATH"\n${PATH_END}`,
    );
    // The rule the shell writers mirror with `case "${SHELL:-}" in ""|*/zsh)`.
    expect(rcRs).toContain('shell.is_none_or(|s| s.is_empty() || s.ends_with("/zsh"))');
    // A regex that silently matched nothing would make the loops below vacuous.
    expect(rustRcCases().length).toBeGreaterThanOrEqual(8);
    const shells = rustShellBindings();
    expect(shells["zsh"]?.endsWith("/zsh")).toBe(true);
    expect(shells["bash"]?.endsWith("/zsh")).toBe(false);
    expect(rustMarkerCases().length).toBeGreaterThanOrEqual(6);
  });
});

describe.skipIf(isWindows)("the shell writers agree with cli_link_rc.rs (F9)", () => {
  for (const [label, withBinaries, run] of WRITERS) {
    test(
      `${label}: rc_targets' case table`,
      async () => {
        for (const c of rustRcCases()) {
          const f = await prepare(withBinaries);
          for (const name of c.existing) await writeFile(join(f.home, name), "# mine\n");
          run(f, c.shell);
          const block = `\n${rustPathBlock(f.localBin)}\n`;
          const written = [...RC_CANDIDATES, RC_FALLBACK].filter((name) => {
            const p = join(f.home, name);
            return existsSync(p) && readFileSync(p, "utf8").includes(block);
          });
          expect({ case: c, written }).toEqual({ case: c, written: c.expected });
          // No stray file: a candidate outside the targets and the pre-existing files is absent.
          const stray = [...RC_CANDIDATES, RC_FALLBACK].filter(
            (name) =>
              !c.expected.includes(name) &&
              !c.existing.includes(name) &&
              existsSync(join(f.home, name)),
          );
          expect({ case: c, stray }).toEqual({ case: c, stray: [] });
        }
      },
      SH_TEST_TIMEOUT_MS,
    );

    test(
      `${label}: has_marker's exact-line rule, and the appended bytes`,
      async () => {
        const cases = [
          ...rustMarkerCases(),
          {
            text: `alias x=y\r\n${PATH_BEGIN}\r\nexport PATH="/x:$PATH"\r\n${PATH_END}\r\n`,
            marked: true,
          },
          { text: `alias x=y\n${PATH_BEGIN}\nexport PATH="/x:$PATH"\n${PATH_END}\n`, marked: true },
        ];
        for (const c of cases) {
          const f = await prepare(withBinaries);
          await writeFile(join(f.home, ".zshrc"), c.text);
          run(f, "/bin/zsh");
          const after = readFileSync(join(f.home, ".zshrc"), "utf8");
          const expected = c.marked ? c.text : `${c.text}\n${rustPathBlock(f.localBin)}\n`;
          expect({ case: c, after }).toEqual({ case: c, after: expected });
        }
      },
      SH_TEST_TIMEOUT_MS,
    );
  }
});

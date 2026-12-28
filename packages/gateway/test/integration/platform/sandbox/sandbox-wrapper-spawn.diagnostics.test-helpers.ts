// What a spawn through `__nimbus-sandbox` prints when it went wrong on a machine nobody can log into.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { canonicalPath } from "../../../../src/platform/sandbox/canonical-path.ts";
import { generateSbplProfile } from "../../../../src/platform/sandbox/darwin.ts";
import type { SandboxPolicy } from "../../../../src/platform/sandbox/sandbox-policy.ts";

/**
 * True in every CI job (GitHub Actions sets `CI=true` on every hosted runner; the repo's own
 * convention — see `reindex-vector-erasure.test.ts`, `item-list-query-latency.test.ts` — reads it
 * the same way). Never true in a plain local `bun test` invocation.
 */
export const IS_CI = process.env["CI"] === "true";

export interface WrapperRun {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly policy: SandboxPolicy;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Should this invocation be dumped? Answered from the SHAPE of the run, never from a list of
 * known error strings.
 *
 * The first version of this matched `["bwrap:", "nimbus-sandbox-wrapper:"]` against stderr — the
 * Linux launcher and the cross-platform wrapper. It was blind on exactly the two platforms that
 * then failed on the push matrix: macOS launches through `sandbox-exec` and Windows through
 * `nimbus-sandbox-helper.exe`, and neither prefix was listed. Both runs reported a bare
 * `Expected: "hello-from-sandbox" / Received: ""` with the reason nowhere in the log. An
 * allow-list of failure signatures is the wrong shape for a diagnostic: it can only recognise
 * failures someone already thought of, and it fails silent on the rest.
 *
 * So: dump on anything ANOMALOUS, and let the green path define normal.
 *  - any stderr at all — no launcher on any platform prints on a clean launch;
 *  - `status === null` — killed by a signal, which no case here expects;
 *  - exit 0 with empty stdout — the shape of "the child never really ran". The two cases that
 *    legitimately produce empty stdout exit 7 and 77, so neither trips this.
 *
 * Verified quiet: the five passing cases on this machine produce no dump.
 */
function isAnomalous(run: WrapperRun): boolean {
  // ON CI, DUMP EVERY RUN. Not a placeholder — a decision made after this predicate went blind
  // TWICE on the same suite:
  //   1. matching stderr against ["bwrap:", "nimbus-sandbox-wrapper:"] missed macOS's
  //      `sandbox-exec` and Windows's `nimbus-sandbox-helper.exe` entirely;
  //   2. the shape-based rewrite below still missed the real macOS failure, which is exit 134
  //      (SIGABRT, translated by the wrapper's signal handler) with EMPTY stdout AND EMPTY
  //      stderr — non-zero, non-null, and not exit-0, so it satisfied no clause.
  // Every attempt to predict which runs are worth reporting has failed against a runner nobody
  // can log into, and each failure cost a full merge-and-revert cycle. Five runs of ~12 lines is
  // a trivial price for never paying that again. Local runs keep the quiet heuristic.
  if (IS_CI) return true;
  if (run.stderr.trim() !== "") return true;
  if (run.status === null) return true;
  return run.status === 0 && run.stdout === "";
}

/**
 * Dump everything about an invocation whose sandbox launcher errored.
 *
 * The launcher writes its diagnosis to STDERR, but every assertion below is about `status` or
 * `stdout`, so without this the stderr is captured and then discarded: the first CI run of this
 * suite reported only `Expected: 7 / Received: 1` and `JSON Parse error: Unexpected EOF`, and the
 * one line that said WHY (`bwrap: No permissions to create new namespace`) never reached the log.
 * A spawn test that cannot tell you why the spawn failed is close to undebuggable on a runner you
 * cannot log into.
 *
 * Deliberately NOT implemented by wrapping each `it` in a try/catch that re-throws: Bun's reporter
 * prints the code frame of the site that threw LAST, so any re-throw — even of the untouched
 * error — replaces the failing assertion's line with the wrapper's (measured, not assumed).
 * Printing from here keeps every frame pointing at the assertion that failed.
 */
/**
 * On darwin, re-run the identical spawn with the sandbox effectively OFF and report whether it
 * then succeeds.
 *
 * This is the one question the existing diagnostics could not answer. A `status: 134` with EMPTY
 * stderr says the child aborted before it could say anything, and that has two very different
 * causes: the SBPL profile denied something the runtime needs at startup, or the runtime cannot
 * run on this machine at all. The kernel-denial step in `ci.yml` was supposed to distinguish them
 * and does not — on the failing run it printed only boot-time `(Sandbox)` kext lines, no denial.
 *
 * The comment in `darwin.ts` is explicit that the previous attempt at this failed by GUESSING at
 * grants (`sysctl-read`, `/dev/urandom`, `/dev/null`), and that the fix must add exactly what a
 * denial names and nothing else. This narrows the search without widening the real profile: the
 * permissive profile is written to a throwaway file, used once for a diagnostic, and never
 * reaches production code.
 */
function darwinPermissiveProbe(run: WrapperRun): string {
  if (process.platform !== "darwin") return "";
  const dir = mkdtempSync(join(tmpdir(), "nimbus-sandbox-probe-"));
  try {
    const profilePath = join(dir, "permissive.sb");
    writeFileSync(profilePath, "(version 1)\n(allow default)\n");
    // BOUNDED. This is a diagnostic that runs inside an already-failing test, so a child that
    // hangs would turn one assertion failure into a suite-wide stall and bury the very thing the
    // probe was added to explain. 15s is far above a startup abort and far below the 60s suite
    // timeout.
    const r = spawnSync("/usr/bin/sandbox-exec", ["-f", profilePath, ...run.argv], {
      encoding: "utf8",
      cwd: run.cwd,
      env: process.env,
      timeout: 15_000,
    });
    if (r.error !== undefined) {
      // A timeout is NOT "it fails unsandboxed too" — the child was still running when we killed
      // it, which says nothing about the profile. Reporting it as a failure would point the next
      // reader away from the profile, the opposite of what this probe is for.
      const code = (r.error as NodeJS.ErrnoException).code ?? "";
      const why =
        code === "ETIMEDOUT"
          ? "TIMED OUT after 15s — the child was still running, so this is INCONCLUSIVE, not an unsandboxed failure"
          : r.error.message;
      return `permissive-probe did not complete: ${why}`;
    }
    return [
      "permissive-probe (same argv, `(allow default)` profile):",
      `  status : ${String(r.status)}`,
      `  stdout : ${JSON.stringify(r.stdout ?? "")}`,
      `  stderr : ${JSON.stringify((r.stderr ?? "").slice(0, 400))}`,
      // Compared against the SANDBOXED status, not against 0. The first version asked
      // `r.status === 0`, which mislabelled every case whose expected exit is non-zero: the
      // `exit 7` test came back "it fails unsandboxed too" when 7 was exactly right. What
      // actually distinguishes the two causes is whether removing the sandbox CHANGES the
      // outcome.
      r.status !== run.status
        ? `  => the runtime is FINE here (unsandboxed status ${String(r.status)} vs sandboxed ${String(run.status)}); the profile is denying something it needs.`
        : "  => identical outcome without the sandbox; this is NOT an SBPL grant problem.",
      // When the permissive run SUCCEEDS, the profile is the problem and the only useful next
      // question is "which rule". SBPL answers it directly: `(trace "<file>")` runs the process
      // unconfined and writes out the rules it actually exercised. That is the mechanism this
      // whole investigation needed and did not have — the kernel denial log in `ci.yml` reports
      // nothing for a `(deny default)` profile, because denials are only logged under
      // `(deny default (with report))`, which is not something to add to a production profile
      // just to read it.
      //
      // Printed rather than acted on automatically: `trace` output is a superset (it records what
      // was touched, not what was required), so it is a candidate list for a human to narrow, in
      // the same spirit as `darwin.ts`'s "add exactly what it names, and nothing else".
      r.status !== run.status ? bisectMissingRule(run) : "",
    ]
      .filter((l) => l !== "")
      .join("\n");
  } catch (e) {
    return `permissive-probe failed to run: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Which paths does the REAL profile still need? Root grant MINUS one path at a time.
 *
 * Three mechanisms for naming a Seatbelt denial have now failed on `macos-15`, each for its own
 * reason, and all three are recorded here so nobody spends a cycle re-trying them:
 *
 *  - `ci.yml`'s kernel-log step: a plain `(deny default)` logs nothing at all.
 *  - `(trace "<file>")`: produced no output file. Trace mode is gone on modern macOS.
 *  - `(deny default (with report))`: rejected at compile time —
 *    "report modifier does not apply to deny action".
 *
 * So instead of asking the kernel what it denied, ask the profile what it is missing: run the real
 * profile once per candidate rule and report which candidates flip the outcome. The candidates are
 * deliberately BROAD (a whole operation class, `(subpath "/")`), because the goal here is to
 * identify the CLASS in one CI round-trip, not to propose the grant — a broad candidate that
 * works tells you where to look, and the narrow rule is then written by hand.
 *
 * Nothing here reaches production: every profile is built in a temp dir, used for one spawn, and
 * deleted. `generateSbplProfile` is called with the same inputs the wrapper used, so what is
 * probed is the profile that actually ran.
 */
function bisectMissingRule(run: WrapperRun): string {
  // Round 5: WITHIN /private/var.
  //
  // The subtractive form named `/private/var` as the single required read outside the system
  // tree, and granting four of its children -- db, select, run, and the per-user cache dir `C` --
  // did not close it. So the needed piece is one of the rest. These deny each candidate from the
  // total grant; whichever BREAKS it is the one.
  //
  // `T` is on the list even though granting it is the outcome to avoid: it is the per-user temp
  // directory, and this suite puts the file the denial test expects to be REFUSED inside it. If T
  // turns out to be required, the fix is not to grant it here but to move that file somewhere the
  // policy genuinely does not reach, so the test keeps meaning something.
  const tmpContainer = dirname(canonicalPath(tmpdir()));
  const CANDIDATES: ReadonlyArray<readonly [string, string]> = [
    [`(deny file-read* (subpath "${canonicalPath(tmpdir())}"))`, "the per-user TEMP dir (T)"],
    [`(deny file-read* (subpath "${tmpContainer}"))`, "the container holding T and C"],
    ['(deny file-read* (subpath "/private/var/folders"))', "all of /private/var/folders"],
    ['(deny file-read* (subpath "/private/var/db"))', "/private/var/db"],
    ['(deny file-read* (subpath "/private/var/tmp"))', "/private/var/tmp"],
    ['(deny file-read* (subpath "/private/var/run"))', "/private/var/run"],
    ['(deny file-read* (subpath "/private/var/select"))', "/private/var/select"],
    ['(deny file-read* (subpath "/private/var/log"))', "/private/var/log"],
  ];
  const dir = mkdtempSync(join(tmpdir(), "nimbus-sandbox-bisect-"));
  try {
    // canonicalPath, exactly as the runner does. The previous probe passed the raw mkdtemp path
    // and printed a profile granting `/var/folders/...` while the kernel sees
    // `/private/var/folders/...` — a misleading diagnostic, and the very bug canonical-path.ts
    // exists to prevent.
    const base = generateSbplProfile({
      cwd: run.cwd,
      tmpdir: canonicalPath(dir),
      policy: run.policy,
    });
    /** What the child does when it is actually allowed to run. Every candidate is judged by this. */
    const runOnce = (extra: string) => {
      const profilePath = join(dir, "candidate.sb");
      // Root grant FIRST, then the extra rule. The ORDER is the mechanism: SBPL takes the last
      // matching rule, so `(allow ... "/")` followed by `(deny ... X)` composes to
      // "everything except X".
      writeFileSync(profilePath, `${base}\n(allow file-read* (subpath "/"))\n${extra}\n`);
      return spawnSync("/usr/bin/sandbox-exec", ["-f", profilePath, ...run.argv], {
        encoding: "utf8",
        cwd: run.cwd,
        env: process.env,
        timeout: 15_000,
      });
    };

    const baselineRun = runOnce("");
    const baseline = baselineRun.status;
    const out: string[] = [
      "bisect-probe — root read grant MINUS one path (REQUIRED = the child needs it):",
      `  baseline with the root grant and no deny: status ${String(baseline)}`,
    ];
    if (baselineRun.error !== undefined || baseline === run.status) {
      // Without a working baseline every candidate would compare against a broken reference and
      // the whole table would be noise. Say so instead of printing ten meaningless rows.
      return `${out[0] ?? ""}\n  ABORTED — the root grant does not repair this run either, so there is nothing to subtract from.`;
    }

    // One budget for the whole probe. 15s is PER candidate, so ten of them is a 150s worst case
    // against a 60s suite timeout — and this runs once per failing wrapper run, not once overall.
    const DEADLINE = Date.now() + 40_000;
    for (const [rule, label] of CANDIDATES) {
      if (Date.now() > DEADLINE) {
        out.push("  (budget exhausted — remaining candidates not run)");
        break;
      }
      const r = runOnce(rule);
      // Compared against the ROOT-GRANT BASELINE measured just above, not against 0 and not
      // against `run.status`.
      //
      // Against 0 was the original bug: on a run whose expected exit is non-zero (`exit 7`), it
      // reports EVERY candidate as unchanged, including ones that repair the profile. Three rounds
      // of this investigation were spent reading exactly that kind of output.
      //
      // Against `run.status` would be wrong too, and differently: in this SUBTRACTIVE form
      // `run.status` is the FAILING status under the real profile, so matching it would mean the
      // candidate broke things. "Still working" means matching what the child does when it is
      // allowed to run, which is what `baseline` holds.
      const stillWorks = r.error === undefined && r.status === baseline;
      // Inverted for the subtractive form: BREAKS IT means the denied path is required.
      out.push(`  ${stillWorks ? "not needed" : "REQUIRED  "} ${rule}   (${label})`);
    }
    return out.join("\n");
  } catch (e) {
    return `bisect-probe failed: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function reportLauncherError(run: WrapperRun): void {
  if (!isAnomalous(run)) return;
  console.error(
    [
      "",
      "--- sandbox launcher anomaly (diagnostics, not asserted) ---",
      `platform : ${process.platform}`,
      `execPath : ${process.execPath}`,
      `tmpdir   : ${tmpdir()}`,
      `cwd      : ${run.cwd}`,
      `policy   : ${JSON.stringify(run.policy.permissions)}`,
      `argv     : ${JSON.stringify(run.argv)}`,
      `status   : ${String(run.status)}`,
      // 134 is SIGABRT, 139 SIGSEGV, 137 SIGKILL. Naming it saves the next reader the arithmetic
      // and makes "the child aborted" legible as something other than an ordinary exit code.
      `signal   : ${run.status !== null && run.status > 128 ? `SIG(${String(run.status - 128)})` : "none"}`,
      `stdout   : ${JSON.stringify(run.stdout)}`,
      "stderr   :",
      run.stderr.replace(/^/gm, "  ").trimEnd(),
      darwinPermissiveProbe(run),
      "----------------------------------------------------------",
    ].join("\n"),
  );
}

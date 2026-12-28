/** Runs one candidate version's role suites through the gateway's judge. */

import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  type EvalQuality,
  inspectPackage,
  type PublishVerdict,
  parseEvalQuality,
  parseEvalRoleDocument,
} from "../../../../registry-format/src/index.ts";
import {
  duration,
  fail,
  lastLine,
  type RemoveDir,
  ROLE_STDERR_TAIL_BYTES,
  ROLE_STDOUT_MAX_BYTES,
  ROLE_TIMEOUT_MS,
  type RoleRun,
  type RunRole,
  removeDir,
  removeQuietly,
  roleCode,
  type ScoreError,
} from "../score-role.ts";
import type { SuiteEntry } from "./types.ts";

/**
 * A deadline under the role's own cap was set by the score run's remaining budget: say so, so a
 * maintainer does not blame a suite that earlier, hanging versions starved of time.
 */
function timeoutBudgetNote(timeoutMs: number): string {
  return timeoutMs < ROLE_TIMEOUT_MS
    ? ` (the score job's remaining time budget; the cap is ${duration(ROLE_TIMEOUT_MS)})`
    : "";
}

/** The role's run, judged: a quality for exactly this `<id>@<version>`, or an error. */
export function judgeRoleRun(
  r: RoleRun,
  want: { id: string; version: string },
  timeoutMs: number = ROLE_TIMEOUT_MS,
): { quality: EvalQuality } | { error: ScoreError } {
  if (r.timedOut) {
    return fail(
      "ERR_EVAL_TIMEOUT",
      `the eval did not finish within ${duration(timeoutMs)}${timeoutBudgetNote(timeoutMs)}`,
    );
  }
  if (r.overflow) {
    return fail(
      "ERR_EVAL_OUTPUT_TOO_LARGE",
      `the eval role printed more than ${String(ROLE_STDOUT_MAX_BYTES)} bytes`,
    );
  }
  if (r.code !== 0) {
    const last = lastLine(r.stderrTail);
    const exited = r.code === null ? "without an exit code" : String(r.code);
    const tail = last === "" ? "" : `: ${last}`;
    return fail("ERR_EVAL_ROLE_FAILED", `the eval role exited ${exited}${tail}`);
  }
  const lines = r.stdout.split("\n").filter((l) => l.trim() !== "");
  const doc = lines.length === 1 ? parseEvalRoleDocument(lines[0] ?? "") : null;
  if (doc === null) {
    return fail(
      "ERR_EVAL_BAD_OUTPUT",
      "the eval role's output is not exactly one valid eval document",
    );
  }
  if (!doc.ok) return fail(roleCode(doc.error.code), doc.error.message);
  if (doc.extensionId !== want.id || doc.version !== want.version) {
    return fail(
      "ERR_EVAL_IDENTITY_MISMATCH",
      `the eval role scored ${doc.extensionId}@${doc.version}, not ${want.id}@${want.version}`,
    );
  }
  const { results: _results, ...quality } = doc.report;
  try {
    return { quality: parseEvalQuality(quality) };
  } catch (e) {
    return fail("ERR_EVAL_BAD_OUTPUT", e instanceof Error ? e.message : String(e));
  }
}

/**
 * Score one validated candidate: unpack its package into a fresh directory under `work` with
 * `inspectPackage` (the role is handed exactly `<dir>/x`, where that puts the files), run the role,
 * judge its output. Never throws: every failure is an error entry. The directory is removed after
 * (a failure to remove it is ignored, never thrown).
 */
export async function scoreCandidate(
  c: {
    verdict: Pick<PublishVerdict, "id" | "version" | "packageSha256">;
    packageBytes: Uint8Array;
  },
  at: { gateway: string; work: string; timeoutMs?: number },
  runRole: RunRole,
  log: (line: string) => void = () => {},
  rm: RemoveDir = removeDir,
): Promise<SuiteEntry> {
  const { id, version, packageSha256 } = c.verdict;
  const dir = mkdtempSync(join(at.work, "score-"));
  try {
    const tgz = join(dir, "package.tgz");
    writeFileSync(tgz, c.packageBytes, { flag: "wx" });
    await inspectPackage(tgz, dir);
    const r = await runRole(at.gateway, join(dir, "x"), at.timeoutMs);
    logStderr(log, `${id}@${version}`, r.stderrTail);
    return { packageSha256, ...judgeRoleRun(r, { id, version }, at.timeoutMs) };
  } catch (e) {
    return {
      packageSha256,
      ...fail(
        "ERR_EVAL_ROLE_FAILED",
        `the eval could not be run: ${e instanceof Error ? e.message : String(e)}`,
      ),
    };
  } finally {
    removeQuietly(rm, dir);
  }
}

/**
 * The role's stderr in the step log, inside a `::stop-commands::` fence: it is the extension's
 * output, and unfenced a line of it could be a workflow command.
 */
export function logStderr(log: (line: string) => void, ref: string, stderrTail: string): void {
  if (stderrTail.trim() === "") return;
  const fence = randomUUID().replaceAll("-", "");
  log(`stderr of the eval role for ${ref} (last ${String(ROLE_STDERR_TAIL_BYTES)} bytes):`);
  log(`::stop-commands::${fence}`);
  log(stderrTail);
  log(`::${fence}::`);
}

/** The `nimbus-gateway` input, refused unless it is an absolute path to an existing file. */
export function assertGateway(gateway: string): void {
  let ok = false;
  try {
    ok = isAbsolute(gateway) && existsSync(gateway) && statSync(gateway).isFile();
  } catch {
    ok = false;
  }
  if (!ok) {
    throw new Error(
      `input "nimbus-gateway" must be an absolute path to an existing file; got ${JSON.stringify(gateway)}`,
    );
  }
}

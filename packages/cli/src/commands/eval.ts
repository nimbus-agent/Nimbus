/**
 * `nimbus eval`, three modes:
 * - `--package <dir>`: run an extension package's eval suites in the sandbox and print the score.
 *   Gateway-free: it spawns the gateway executable's `__nimbus-eval` role, which writes exactly ONE
 *   JSON document to stdout, and renders that. The document is validated by the one shared
 *   validator in `@nimbus-dev/registry-format`.
 * - `--extension <id>`: the running gateway evaluates one installed extension behind ONE owner
 *   approval (`extension.eval`), answered at a terminal.
 * - `--installed [--threshold <n>]`: every enabled installed extension behind ONE approval, each
 *   local score compared with its source registry's signed score (`eval-installed.ts`).
 * The CLI never imports gateway source; it reaches the gateway over IPC only.
 */
import { isAbsolute, relative, resolve } from "node:path";
import { resolveGatewayLaunch } from "../lib/resolve-gateway-launch.ts";
import { type ParsedArgs, parseArgs, USAGE, usageProblem } from "./eval/args.ts";
import {
  realIsTTY,
  realWithClient,
  runAllInstalledEval,
  runInstalledEval,
} from "./eval/installed-modes.ts";
import { runRecord } from "./eval/record-mode.ts";
import { cliFailure, interpretRoleResult, renderReport, reportFailure } from "./eval/report.ts";
import { EVAL_ROLE_WALL_CLOCK_MS, spawnEvalRole } from "./eval/role-spawn.ts";
import type { EvalCliDeps } from "./eval/types.ts";

export {
  type ByteKeeper,
  EVAL_ROLE_STDERR_KEEP_BYTES,
  EVAL_ROLE_STDOUT_MAX_BYTES,
  EVAL_ROLE_WALL_CLOCK_MS,
  firstBytesKeeper,
  lastBytesKeeper,
  readCapped,
  spawnEvalRole,
  spawnEvalRoleWithGrace,
} from "./eval/role-spawn.ts";
export type { EvalCliDeps, EvalSpawnResult } from "./eval/types.ts";

export type { ExtensionEvalEntry } from "./eval-installed.ts";

function defaultDeps(): EvalCliDeps {
  return {
    launch: () => resolveGatewayLaunch(process.execPath, import.meta.url),
    spawnRole: spawnEvalRole,
    log: (s) => console.log(s),
    err: (s) => console.error(s),
    isTTY: realIsTTY,
    withClient: realWithClient,
  };
}

function isInsidePackage(rel: string): boolean {
  return rel !== "" && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

/**
 * The role matches a suite by its package-relative POSIX path (`evals/x.eval.json`). Accept what a
 * shell hands over — `evals\x.eval.json`, `./evals/...`, an absolute path inside the package — and
 * pass that form; a path outside the package is passed on unchanged (POSIX) for the role to refuse.
 */
export function packageRelativeSuite(pkgAbs: string, suite: string): string {
  const posixSuite = suite.replaceAll("\\", "/");
  const rel = relative(pkgAbs, resolve(pkgAbs, posixSuite)).replaceAll("\\", "/");
  return isInsidePackage(rel) ? rel : posixSuite;
}

function roleArgsFor(pkgArg: string, suite: string | undefined): string[] {
  const pkg = resolve(pkgArg);
  const out = ["__nimbus-eval", "--package", pkg];
  if (suite !== undefined) out.push("--suite", packageRelativeSuite(pkg, suite));
  return out;
}

/** The modes that are not a plain `--package` run: installed, one extension, or `--record`. */
function dispatchMode(p: ParsedArgs, d: EvalCliDeps): Promise<number> | null {
  if (p.installed) return runAllInstalledEval(p, d);
  if (p.extension !== undefined) return runInstalledEval(p, d);
  if (p.record !== undefined && p.pkg !== undefined) {
    return runRecord({ ...p, pkg: p.pkg, record: p.record }, d);
  }
  return null;
}

/**
 * Returns the process exit code: 2 on a usage or eval error; with `--installed`, 1 when any
 * extension regressed against its registry's score; otherwise 0 when the eval ran (any score).
 */
export async function runEval(args: readonly string[], deps?: EvalCliDeps): Promise<number> {
  const d = deps ?? defaultDeps();
  const p = parseArgs(args);
  const problem = usageProblem(p);
  const mode = problem === null ? dispatchMode(p, d) : null;
  if (mode !== null) return await mode;
  if (problem !== null || p.pkg === undefined) {
    d.err(problem ?? USAGE);
    return 2;
  }
  const plan = d.launch();
  if (!plan.ok) return reportFailure(d, p.json, cliFailure("ERR_EVAL_LAUNCH", plan.message), "");
  const cmd = [...plan.cmd, ...roleArgsFor(p.pkg, p.suite)];
  const res = await d.spawnRole(cmd, plan.cwd, EVAL_ROLE_WALL_CLOCK_MS);
  const tail = new TextDecoder().decode(res.stderr).trim();
  const outcome = interpretRoleResult(res);
  if (outcome.kind === "failure") {
    return reportFailure(d, p.json, cliFailure(outcome.code, outcome.message), tail);
  }
  const { doc, text } = outcome;
  if (!doc.ok) {
    const prose = `${doc.error.code}: ${doc.error.message}`;
    return reportFailure(d, p.json, { prose, document: text }, tail);
  }
  if (p.json) d.log(text);
  else
    for (const line of renderReport({
      id: doc.extensionId,
      version: doc.version,
      report: doc.report,
    })) {
      d.log(line);
    }
  return 0;
}

/** `--record`: run each case twice in the eval role and write the suite it returns. */

import { resolve } from "node:path";
import { type EvalRecordDocument, parseEvalRecordDocument } from "@nimbus-dev/registry-format";
import { WriteFileError } from "../../lib/write-file-exclusive.ts";
import {
  prepareRecord,
  renderRecorded,
  skipLines,
  writeRecordedSuite,
} from "../eval-record-cli.ts";
import type { ParsedArgs } from "./args.ts";
import { cliFailure, interpretRoleResult, reportFailure } from "./report.ts";
import { EVAL_ROLE_WALL_CLOCK_MS } from "./role-spawn.ts";
import type { EvalCliDeps } from "./types.ts";

/** `--record`: refuse what can be refused, spawn the role once, write the suite it returns. */
export async function runRecord(p: ParsedArgs & { pkg: string; record: string }, d: EvalCliDeps) {
  const prep = prepareRecord({ pkg: p.pkg, record: p.record, out: p.out, force: p.force }, d.err);
  if (!prep.ok) {
    return reportFailure(d, p.json, cliFailure("ERR_EVAL_RECORD_REFUSED", prep.message), "");
  }
  const plan = d.launch();
  if (!plan.ok) return reportFailure(d, p.json, cliFailure("ERR_EVAL_LAUNCH", plan.message), "");
  const pkgAbs = resolve(p.pkg);
  const cmd = [
    ...plan.cmd,
    "__nimbus-eval",
    "--package",
    pkgAbs,
    "--record",
    prep.plan.inputsAbs,
    "--json",
  ];
  const res = await d.spawnRole(cmd, plan.cwd, EVAL_ROLE_WALL_CLOCK_MS);
  const tail = new TextDecoder().decode(res.stderr).trim();
  const outcome = interpretRoleResult<EvalRecordDocument>(res, parseEvalRecordDocument);
  if (outcome.kind === "failure") {
    return reportFailure(d, p.json, cliFailure(outcome.code, outcome.message), tail);
  }
  const { doc, text } = outcome;
  if (!doc.ok) {
    const prose = `${doc.error.code}: ${doc.error.message}`;
    const lines = skipLines(doc.error.skipped ?? []);
    const extra = [tail, ...lines].filter((l) => l !== "").join("\n");
    return reportFailure(d, p.json, { prose, document: text }, extra);
  }
  try {
    writeRecordedSuite(pkgAbs, prep.plan, doc);
  } catch (e) {
    const message = e instanceof WriteFileError ? e.message : `could not record: ${String(e)}`;
    return reportFailure(d, p.json, cliFailure("ERR_EVAL_RECORD_WRITE", message), tail);
  }
  if (p.json) d.log(JSON.stringify({ ...doc, written: prep.plan.outRel }));
  else for (const line of renderRecorded(prep.plan.outRel, doc)) d.log(line);
  return 0;
}

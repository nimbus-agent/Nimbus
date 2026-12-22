/** `--extension` and `--installed`: the gateway evaluates installed extensions behind one terminal approval. */

import { BATCH_RPC_TIMEOUT_MS } from "../../lib/rpc-timeouts.ts";
import {
  DEFAULT_EVAL_THRESHOLD,
  type ExtensionEvalEntry,
  parseEvalResults,
  reportInstalledFailure,
  runEvalInstalled,
} from "../eval-installed.ts";
import { withTerminalConsentClient } from "../pack.ts";
import type { ParsedArgs } from "./args.ts";
import { cliFailure, renderReport, reportFailure } from "./report.ts";
import type { EvalCliDeps } from "./types.ts";

export const realIsTTY = (): boolean =>
  process.stdin.isTTY === true && process.stdout.isTTY === true;
// The request carries the owner's approval (no gateway-side timer) AND then up to the 10-minute eval run per id,
// so it uses the batch budget like `pack install`, not the one-hour interactive one.
export const realWithClient: NonNullable<EvalCliDeps["withClient"]> = (fn) =>
  withTerminalConsentClient(fn, BATCH_RPC_TIMEOUT_MS);

/** Validate `extension.eval`'s answer for the one requested id; null when it is not one. */
function parseExtensionEntry(raw: unknown, id: string): ExtensionEvalEntry | null {
  return parseEvalResults(raw, [id])?.[0] ?? null;
}

const NOT_APPROVED = "ERR_EXTENSION_EVAL_NOT_APPROVED";

const NON_TTY_SUBJECT = {
  "--extension": "an extension",
  "--installed": "installed extensions",
} as const;

/**
 * The approval is terminal-only (no `--yes`, no non-TTY): refused before any connection is made.
 * Returns the exit code when refused, null when a person can answer.
 */
function refuseNonInteractive(
  p: ParsedArgs,
  d: EvalCliDeps,
  flag: keyof typeof NON_TTY_SUBJECT,
): number | null {
  if (p.yes) {
    d.err(
      `nimbus eval ${flag} has no --yes: the approval must be answered by a person at a terminal.`,
    );
    return 2;
  }
  if (!(d.isTTY ?? realIsTTY)()) {
    d.err(
      `Refusing to evaluate ${NON_TTY_SUBJECT[flag]} in non-TTY mode: the approval must be answered at a terminal.`,
    );
    return 2;
  }
  return null;
}

/**
 * `--installed`: every enabled installed extension behind ONE owner approval, compared with its
 * source registry's score. `extension.list`, `extension.eval` and `registry.info` share ONE client.
 */
export async function runAllInstalledEval(p: ParsedArgs, d: EvalCliDeps): Promise<number> {
  const refused = refuseNonInteractive(p, d, "--installed");
  if (refused !== null) return refused;
  const withClient = d.withClient ?? realWithClient;
  const opts = { threshold: p.threshold ?? DEFAULT_EVAL_THRESHOLD, json: p.json };
  // The run's exit code, once it has one: a failure after the run (the client's disconnect) has
  // nothing left to report, and must not print a second document.
  const done: { code?: number } = {};
  try {
    await withClient(async (call) => {
      done.code = await runEvalInstalled(opts, { call, log: d.log, err: d.err });
    });
  } catch (e) {
    if (done.code === undefined) {
      const message = e instanceof Error ? e.message : String(e);
      return reportInstalledFailure(opts, d, { kind: "failure", code: "ERR_EVAL_IPC", message });
    }
  }
  return done.code ?? 2;
}

/**
 * `--extension <id>`: the gateway evaluates an installed extension behind ONE owner approval. The
 * approval is terminal-only (no `--yes`, no non-TTY), refused before any connection is made.
 */
export async function runInstalledEval(p: ParsedArgs, d: EvalCliDeps): Promise<number> {
  const refused = refuseNonInteractive(p, d, "--extension");
  if (refused !== null) return refused;
  const withClient = d.withClient ?? realWithClient;
  const id = (p.extension ?? "").trim();
  let entry: ExtensionEvalEntry | null;
  try {
    const raw = await withClient((call) => call<unknown>("extension.eval", { ids: [id] }));
    entry = parseExtensionEntry(raw, id);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const code = message.includes(NOT_APPROVED) ? NOT_APPROVED : "ERR_EVAL_IPC";
    return reportFailure(d, p.json, cliFailure(code, message), "");
  }
  if (entry === null) {
    const bad = cliFailure("ERR_EVAL_BAD_RESPONSE", "the gateway's answer was not a valid result");
    return reportFailure(d, p.json, bad, "");
  }
  if (!entry.ok) {
    const prose = `${entry.error.code}: ${entry.error.message}`;
    return reportFailure(d, p.json, { prose, document: JSON.stringify(entry) }, "");
  }
  if (p.json) d.log(JSON.stringify(entry));
  else for (const line of renderReport(entry)) d.log(line);
  return 0;
}

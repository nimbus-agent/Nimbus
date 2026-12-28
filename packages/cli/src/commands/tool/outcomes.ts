/** What a `nimbus tool` call came back with: how it is printed and which exit code it maps to. */

import {
  OWNER_NOT_APPROVED_EXIT,
  OWNER_REFUSED_EXIT,
  ownerNoLine,
} from "../../lib/owner-terminal.ts";

/**
 * Control outcomes: the ordinary codes every owner-approval command uses (OR-P2-NOTTY). There is no
 * `wallClock`/`outputCap` pair here -- a tool registration has no running-script phase to bound, only
 * "the owner approved it" (`denied` (1) when they didn't) or "it never got that far" (`refused` (2):
 * a usage error, no interactive terminal, a gateway refusal). They were 126/127, the shell's
 * "not executable" / "not found", which misleads a script.
 */
export const TOOL_EXIT_CODES = {
  denied: OWNER_NOT_APPROVED_EXIT,
  refused: OWNER_REFUSED_EXIT,
} as const;

/** What a `toolgen.create` call resolves to, mirroring the gateway's `ToolgenOutcome`. */
export interface ToolOutcomeShape {
  readonly status: string;
  readonly code?: string;
  readonly toolId?: string;
  /**
   * Mirrors the gateway's `DraftedTool.locality` (packages/gateway/src/toolgen/toolgen-draft.ts).
   * Present only on a draft-related refusal -- the gate has no locality to report for a refusal
   * decided before drafting (a disabled capability, org policy, a bad host).
   */
  readonly locality?: "local" | "remote";
}

/** Where rendered output goes. Injected so rendering is testable without a live process. */
export interface OutcomeSink {
  readonly out: (s: string) => void;
  readonly err: (s: string) => void;
}

/**
 * Map a `toolgen.create` outcome to a process exit code. An unrecognised shape maps to `refused`,
 * never 0 -- exiting 0 on something this command did not understand would read as "it registered".
 */
export function exitCodeForTool(outcome: ToolOutcomeShape): number {
  if (outcome.status === "registered") return 0;
  if (outcome.status === "denied" || outcome.status === "no_answer") return TOOL_EXIT_CODES.denied;
  return TOOL_EXIT_CODES.refused;
}

/**
 * Write a `toolgen.create` outcome to the user. Pure over an injected sink, matching
 * `exec.ts`'s `renderOutcome` split.
 */
export function renderToolOutcome(outcome: ToolOutcomeShape, sink: OutcomeSink): void {
  if (outcome.status === "registered") {
    sink.out(`Tool registered: ${outcome.toolId ?? "(unknown id)"}\n`);
    return;
  }
  if (outcome.status === "denied" || outcome.status === "no_answer") {
    sink.err(ownerNoLine(outcome.status, "tool registration denied"));
    return;
  }
  sink.err(`nimbus: refused (${outcome.code ?? "unknown"})\n`);
  // Only when the failing route was LOCAL: suggesting a bigger local model to someone already on
  // a frontier model is noise, not help.
  if (outcome.code === "ERR_TOOLGEN_DRAFT_INVALID" && outcome.locality === "local") {
    sink.err(
      "hint: the local model could not produce a valid tool. Either configure a larger local\n" +
        "      model (see [llm] min_reasoning_params) or allow remote drafting with\n" +
        '      [tool_generation] drafting = "allow-remote".\n',
    );
  }
}

/** What `toolgen.save` resolves to, mirroring the gateway's `ToolgenSaveOutcome`. */
export interface ToolSaveOutcomeShape {
  readonly status: string;
  readonly code?: string;
  readonly toolId?: string;
}

/**
 * Map a `toolgen.save` outcome to a process exit code. `already_saved` and `repaired` are BOTH
 * success (no fresh consent decision, but the tool is durably saved). An unrecognised status maps
 * to `refused`, never 0, matching `exitCodeForTool`.
 */
export function exitCodeForSave(outcome: ToolSaveOutcomeShape): number {
  if (
    outcome.status === "saved" ||
    outcome.status === "already_saved" ||
    outcome.status === "repaired"
  ) {
    return 0;
  }
  if (outcome.status === "denied" || outcome.status === "no_answer") return TOOL_EXIT_CODES.denied;
  return TOOL_EXIT_CODES.refused;
}

/** Write a `toolgen.save` outcome to the user. Pure over an injected sink, matching
 * `renderToolOutcome`'s split. */
export function renderToolSaveOutcome(outcome: ToolSaveOutcomeShape, sink: OutcomeSink): void {
  switch (outcome.status) {
    case "saved":
      sink.out(
        `Tool saved: ${outcome.toolId ?? "(unknown id)"}. It will now survive a gateway restart.\n`,
      );
      return;
    case "already_saved":
      sink.out(
        `Tool ${outcome.toolId ?? "(unknown id)"} is already saved with these exact contents; nothing to do.\n`,
      );
      return;
    case "repaired":
      sink.out(
        `Tool ${outcome.toolId ?? "(unknown id)"}'s saved copy was repaired -- its content was already approved.\n`,
      );
      return;
    case "denied":
    case "no_answer":
      sink.err(ownerNoLine(outcome.status, "tool save denied"));
      return;
    default:
      sink.err(`nimbus: save refused (${outcome.code ?? "unknown"})\n`);
      return;
  }
}

/**
 * What a `toolgen.invoke` call resolves to, mirroring the gateway's `ToolgenInvokeOutcome`
 * (Task 4's `toolgen.invoke` IPC method). Defined LOCALLY rather than imported -- `packages/cli`
 * reaches the gateway over IPC only, never its source; see `ToolOutcomeShape`, above, for the
 * same pattern this mirrors field for field.
 */
export interface ToolInvokeOutcomeShape {
  readonly status: string;
  readonly toolId?: string;
  readonly result?: unknown;
  readonly durationMs?: number;
  readonly error?: string;
  readonly code?: string;
  readonly reason?: string;
}

/**
 * Map a `toolgen.invoke` outcome to a process exit code. An unrecognised shape maps to `refused`,
 * never 0, matching `exitCodeForTool`'s identical rule -- exiting 0 on something this command did
 * not understand would read as "it ran".
 */
export function exitCodeForInvoke(outcome: ToolInvokeOutcomeShape): number {
  if (outcome.status === "executed") return 0;
  if (outcome.status === "failed") return 1;
  return TOOL_EXIT_CODES.refused;
}

function humanResultText(result: unknown): string {
  if (result === undefined || result === null) return "(no output)";
  if (typeof result === "string") return result;
  return JSON.stringify(result, null, 2);
}

/**
 * The run's duration, on STDERR. Stdout carries the tool's result verbatim so it can be piped, and
 * a timing line there would corrupt exactly the output a script consumes. Absent `durationMs` (a
 * refusal carries none) prints nothing rather than a misleading `0 ms`.
 */
function reportDuration(sink: OutcomeSink, verb: string, durationMs: number | undefined): void {
  if (durationMs === undefined) return;
  sink.err(`nimbus: ${verb} ${durationMs} ms\n`);
}

/**
 * Write a `toolgen.invoke` outcome to the user. Pure over an injected sink, matching
 * `renderToolOutcome`/`renderToolSaveOutcome`'s split.
 *
 * `--json` governs only the `executed` arm's SUCCESS rendering -- the bare JSON result on stdout
 * and nothing else, not even the duration. A `failed`/`refused` outcome always goes to stderr as
 * text, since there is no result value to serialize and a caller piping `--json` output still needs
 * a human-readable reason on a non-zero exit.
 */
export function renderToolInvokeOutcome(
  outcome: ToolInvokeOutcomeShape,
  sink: OutcomeSink,
  json: boolean,
): void {
  if (outcome.status === "executed") {
    if (json) {
      // `?? null` guards `JSON.stringify(undefined)`, which returns `undefined` (not a string)
      // rather than the literal text `"undefined"` -- an absent result must still print something
      // parseable.
      sink.out(`${JSON.stringify(outcome.result ?? null, null, 2)}\n`);
      return;
    }
    sink.out(`${humanResultText(outcome.result)}\n`);
    reportDuration(sink, "completed in", outcome.durationMs);
    return;
  }
  if (outcome.status === "failed") {
    sink.err(`nimbus: ${outcome.error ?? "unknown error"}\n`);
    reportDuration(sink, "failed after", outcome.durationMs);
    return;
  }
  sink.err(`nimbus: refused (${outcome.code ?? "unknown"})\n`);
  if (outcome.reason !== undefined && outcome.reason !== "") {
    sink.err(`  ${outcome.reason}\n`);
  }
}

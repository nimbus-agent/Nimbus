import { stripControlChars } from "../lib/strip-control-chars.ts";
import { renderTable } from "../lib/table.ts";

/** Steps in a stored `steps_json`, or `undefined` when it does not parse as an array. */
function stepCount(stepsJson: unknown): number | undefined {
  if (typeof stepsJson !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(stepsJson);
    return Array.isArray(parsed) ? parsed.length : undefined;
  } catch {
    return undefined;
  }
}

function sourceText(source: unknown): string {
  const s = source as { kind?: unknown; edited?: unknown } | null | undefined;
  if (s?.kind === "local") return "local";
  if (s?.kind === "imported") return s.edited === true ? "imported (edited)" : "imported";
  return "—";
}

function updatedText(updatedAt: unknown): string {
  if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) return "—";
  const d = new Date(updatedAt);
  return Number.isNaN(d.getTime()) ? "—" : d.toISOString().slice(0, 16).replace("T", " ");
}

/**
 * The human view of `workflow.list`: one row per workflow, never the stored `steps_json` (a saved
 * workflow can be hundreds of KB). `--json` prints the gateway's payload unchanged instead.
 */
export function formatWorkflowList(workflows: unknown): string[] {
  const rows = Array.isArray(workflows) ? (workflows as Record<string, unknown>[]) : [];
  if (rows.length === 0) return ["No saved workflows."];
  return renderTable(
    ["Name", "Steps", "Schedule", "Source", "Updated"],
    rows.map((w) => {
      const steps = stepCount(w["steps_json"]);
      const schedule = w["schedule"];
      return [
        typeof w["name"] === "string" ? w["name"] : "—",
        steps === undefined ? "?" : String(steps),
        typeof schedule === "string" && schedule !== "" ? schedule : "—",
        sourceText(w["source"]),
        updatedText(w["updated_at"]),
      ];
    }),
  );
}

/** The terminal statuses of a run that did not do its work (`workflow-runner/types.ts`). */
const UNFINISHED: ReadonlySet<unknown> = new Set(["error", "cancelled", "blocked_on_approval"]);

/** Whether a run result means the command failed, for the exit code. */
export function runDidNotFinish(out: unknown): boolean {
  return UNFINISHED.has((out as { status?: unknown } | null | undefined)?.status);
}

/**
 * A finished (or resumed) run: one line with its status, how its steps ended and the run id, then
 * the reason of each step that failed. Returns
 * `undefined` for a payload that is not a run result (for instance a `--discard` acknowledgement),
 * so the caller falls back to the raw JSON rather than inventing a summary.
 */
export function formatRunSummary(out: unknown): string | undefined {
  const r = out as { runId?: unknown; status?: unknown; stepResults?: unknown } | null | undefined;
  if (typeof r?.status !== "string" || !Array.isArray(r.stepResults)) return undefined;
  const results = r.stepResults as Array<{
    label?: unknown;
    status?: unknown;
    error?: unknown;
  }>;
  const ok = results.filter((s) => s.status === "done").length;
  const failed = results.filter((s) => s.status === "error").length;
  const other = results.length - ok - failed;
  const parts = [`${String(ok)} ok`, `${String(failed)} failed`];
  if (other > 0) parts.push(`${String(other)} other`);
  const id = typeof r.runId === "string" ? ` (run ${r.runId})` : "";
  const count = `${String(results.length)} ${results.length === 1 ? "step" : "steps"}`;
  const reasons = results
    .filter((s) => typeof s.error === "string" && s.error !== "")
    .map((s) => {
      const label = typeof s.label === "string" ? s.label : "step";
      return stripControlChars(`  ${label}: ${String(s.error)}`);
    });
  return [`Workflow run ${r.status}: ${count}, ${parts.join(", ")}${id}`, ...reasons].join("\n");
}

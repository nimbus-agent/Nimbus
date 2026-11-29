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

/**
 * One line for a finished (or resumed) run: status, how its steps ended and the run id. Returns
 * `undefined` for a payload that is not a run result (for instance a `--discard` acknowledgement),
 * so the caller falls back to the raw JSON rather than inventing a summary.
 */
export function formatRunSummary(out: unknown): string | undefined {
  const r = out as { runId?: unknown; status?: unknown; stepResults?: unknown } | null | undefined;
  if (typeof r?.status !== "string" || !Array.isArray(r.stepResults)) return undefined;
  const results = r.stepResults as Array<{ status?: unknown }>;
  const ok = results.filter((s) => s.status === "done").length;
  const failed = results.filter((s) => s.status === "error").length;
  const other = results.length - ok - failed;
  const parts = [`${String(ok)} ok`, `${String(failed)} failed`];
  if (other > 0) parts.push(`${String(other)} other`);
  const id = typeof r.runId === "string" ? ` (run ${r.runId})` : "";
  return `Workflow run ${r.status}: ${String(results.length)} steps, ${parts.join(", ")}${id}`;
}

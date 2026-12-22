/**
 * Renderer + wire-shape narrowing for `nimbus explain last`. Pure: a validated record in, a string out.
 *
 * The wire shape is re-declared here rather than imported: `packages/cli` reaches the gateway over
 * IPC only and never imports gateway source (a repo dependency rule). The gateway-side type is
 * `AskExplainRecord` in `gateway/src/engine/ask-explain-types.ts`; the seam between the two
 * independently-declared shapes is covered by `explain-format-wire.test.ts`, which round-trips one
 * record per route through `parseExplainLastResult` → `formatExplain`, plus
 * `packages/gateway/test/e2e/explain-last.e2e.test.ts`, which asserts the key set of a record a
 * real gateway produced against the parser in `explain-format/parse.ts`.
 *
 * This renderer IS the product: every honesty rule below exists because the upstream collector
 * (`run-ask.ts`) went to real trouble to distinguish "never scored" from "scored zero", "given to
 * the model" from "read by the model", and "no pool was built" from "a pool was built and lost".
 * A renderer that flattens any of those distinctions back into one undifferentiated shape defeats
 * the whole feature, so every rule has its own test — see `explain-format.test.ts`.
 */

import { renderCommonFields } from "./explain-format/header-fields.ts";
import { renderLocalContextPayload } from "./explain-format/retrieval.ts";
import type { CollectedToolCall, ExplainRecordView } from "./explain-format/types.ts";

export { parseExplainLastResult, parseExplainRecordView } from "./explain-format/parse.ts";
export type {
  CandidateOutcome,
  ClassifierVerdict,
  CollectedToolCall,
  ContributingPass,
  ExplainLastResult,
  ExplainRecordBase,
  ExplainRecordView,
  FallbackInfo,
  LocalCandidate,
  LocalContextPayload,
  ModelRoute,
  PrimaryRetrieval,
  SourceSummaryEntry,
  Truncation,
} from "./explain-format/types.ts";

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

export type FormatExplainOptions = { readonly noColor?: boolean };

const ESC = String.fromCodePoint(27);
const BOLD = `${ESC}[1m`;
const RESET = `${ESC}[0m`;

function renderToolCallLine(t: CollectedToolCall): string {
  const head = `  - ${t.toolId} (${t.service}) [${t.status}] ${t.durationMs}ms`;
  if (t.ranking === undefined) return head;
  const sources =
    t.ranking.sourceSummary.length === 0
      ? "no sources"
      : t.ranking.sourceSummary.map((s) => `${s.count} ${s.service}/${s.type}`).join(", ");
  return `${head} — ranked internally: ${t.ranking.itemsInWindow} of ${t.ranking.totalMatches} in window (${sources})`;
}

function renderAgentToolsSection(
  r: Extract<ExplainRecordView, { route: "agent_tools" }>,
): string[] {
  const lines: string[] = [
    "The model chose which tools to call. Ranking happened per tool call — each " +
      "`searchLocalIndex` call ranked internally — but nothing ranked across the whole turn.",
    "",
  ];
  if (r.toolCalls.length === 0) {
    lines.push("(no tool calls were made)", "");
  } else {
    for (const t of r.toolCalls) {
      lines.push(renderToolCallLine(t));
    }
    lines.push("");
  }
  if (r.localContextAlsoGiven !== undefined) {
    lines.push(
      ...renderLocalContextPayload(
        r.localContextAlsoGiven,
        "Local context assembled before the fallback (this pool was in the agent's prompt on this turn)",
      ),
    );
  }
  return lines;
}

/** Renders a validated `ask.explainLast` record as human-readable text. */
export function formatExplain(record: ExplainRecordView, opts?: FormatExplainOptions): string {
  const noColor = opts?.noColor ?? false;
  const title = noColor ? "nimbus explain last" : `${BOLD}nimbus explain last${RESET}`;
  const lines: string[] = [title, "", ...renderCommonFields(record)];

  switch (record.route) {
    case "empty_index":
      lines.push(
        "The index was empty when this ask ran, so no local candidates were retrieved.",
        "",
      );
      break;
    case "local_context":
      lines.push(...renderLocalContextPayload(record, undefined));
      break;
    case "agent_tools":
      lines.push(...renderAgentToolsSection(record));
      break;
    case "plan_dispatch":
      lines.push(`Plan: ${record.plan}`, "");
      break;
    case "failed":
      lines.push(`Stage: ${record.stage}`, `Error: ${record.error}`);
      // Present only for a "dispatch"-stage failure — the plan a connector/executor error was
      // being dispatched against, without which a reader has no idea what the turn was doing.
      if (record.plan !== undefined) {
        lines.push(`Plan:  ${record.plan}`);
      }
      lines.push("");
      break;
  }

  return `${lines.join("\n")}\n`;
}

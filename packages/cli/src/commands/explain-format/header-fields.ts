/** The lines of an explain record that every record has: when, where the model ran and how it was routed. */

import type { ClassifierVerdict, ExplainRecordView, ModelRoute, NamedSources } from "./types.ts";

export const fmtTimestamp = (ms: number): string =>
  `${new Date(ms).toISOString().replace("T", " ").slice(0, 19)} UTC`;

function renderModelRoute(m: ModelRoute | undefined): string {
  if (m === undefined) return "no model route was resolved";
  const fallback = m.fallbackFrom === undefined ? "" : ` — fallback, ${m.fallbackFrom}`;
  return `${m.provider} / ${m.model} (${m.isLocal ? "local" : "remote"})${fallback}`;
}

function renderClassifier(c: ClassifierVerdict): string {
  if (!c.called) return `not called — ${c.reason}`;
  const entities = Object.entries(c.entities);
  const entityPairs = entities.map(([k, val]) => `${k}=${val}`).join(", ");
  const entitiesPart = entities.length === 0 ? "" : ` entities={${entityPairs}}`;
  return `intent=${c.intent} confidence=${c.confidence.toFixed(2)} destination=${c.destination}${entitiesPart}`;
}

function renderSources(s: NamedSources): string {
  const empty = s.missing.length === 0 ? "" : ` (nothing indexed from ${s.missing.join(", ")})`;
  return `${s.services.join(", ")} — ${s.strict ? "only these" : "these first"}${empty}`;
}

export function renderCommonFields(r: ExplainRecordView): string[] {
  const lines: string[] = [
    `Asked:       ${fmtTimestamp(r.askedAt)}`,
    `Question:    ${r.question}`,
    `Duration:    ${r.durationMs}ms`,
    `Source:      ${r.source}`,
    `Persona:     ${r.persona}`,
    `Model route: ${renderModelRoute(r.modelRoute)}`,
    `Classifier:  ${renderClassifier(r.classifier)}`,
  ];
  if (r.sources !== undefined) lines.push(`Asked of:    ${renderSources(r.sources)}`);
  if (r.fallbackFromLocalRouter !== undefined) {
    lines.push(
      "",
      "Fallback: the local model failed and this turn re-ran on the agent. " +
        `Error: ${r.fallbackFromLocalRouter.error}`,
    );
  }
  lines.push("", `Route: ${r.route}`, "");
  return lines;
}

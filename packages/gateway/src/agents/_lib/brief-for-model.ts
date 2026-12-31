import type { SynthInput } from "./brief-kinds.ts";

const INCIDENT_KINDS: ReadonlySet<string> = new Set([
  "incident_postmortem",
  "incident_investigation",
]);

/**
 * What a model is given of a brief. The deployments that may matter stay behind: their block is attached word for
 * word after the rewrite, and prose about them would read like a stated cause.
 */
export function briefForModel(brief: SynthInput): unknown {
  if (!INCIDENT_KINDS.has(brief.kind)) return brief;
  return JSON.parse(
    JSON.stringify(brief, (key, value: unknown) => (key === "candidates" ? undefined : value)),
  );
}

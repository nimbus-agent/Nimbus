import type { NimbusPersonaToml } from "../../config/persona.ts";
import { personaDirective } from "../../engine/persona.ts";
import type { SynthInput } from "./brief-kinds.ts";
import {
  UPDATE_LEAD_HEADING,
  UPDATE_LEAD_MAX,
  UPDATE_LEAD_NONE,
} from "./incident-update-brief-render.ts";
import { reservedHeadingsFor } from "./reserved-sections.ts";

/** Strip the leading `#`s off a reserved heading literal (`"## Gaps"` → `"Gaps"`) for prose. */
function bareHeading(heading: string): string {
  return heading.replace(/^#+\s*/, "");
}

/**
 * Join heading names into "`A`, `B`, or `C`" (Oxford-comma-free, matching this file's existing
 * prose style) — or just "`A`" for the common one-heading case (fourteen of sixteen kinds;
 * `glossary` reserves two and `negotiate` three).
 *
 * That parenthetical read "fourteen of fifteen" before `standup` landed, and was already wrong by
 * one: with fifteen kinds, `glossary` and `negotiate` left THIRTEEN reserving exactly one heading.
 * Derived from `RESERVED_HEADINGS_BY_KIND` rather than incremented, since bumping a number that
 * was never right just carries the error forward — which is what a mechanical fifteen-to-sixteen
 * sweep of this file's prose did on the first pass.
 */
function formatHeadingList(names: readonly string[]): string {
  const quoted = names.map((n) => `\`${n}\``);
  if (quoted.length <= 1) return quoted.join("");
  const last = quoted.at(-1) ?? "";
  // No Oxford comma at two items: glossary reserves exactly two (`Terms`, `Gaps`) and read
  // "a `Terms`, or `Gaps` section", which is not a sentence.
  if (quoted.length === 2) return `${quoted[0] ?? ""} or ${last}`;
  return `${quoted.slice(0, -1).join(", ")}, or ${last}`;
}

/**
 * The reserved-section instruction, derived from `reservedHeadingsFor(brief)` rather than a
 * single hardcoded sentence. Global text naming `Sources`/`Evidence not available from the
 * index` for every kind was a real regression (I31 fix-round): only `negotiate` reserves those
 * two — `RESERVED_HEADINGS_BY_KIND` is per-kind precisely so a kind that legitimately renders
 * its own `## Sources` (glossary's term-mode citation rows, `render.ts`) is not gagged by a
 * blanket instruction meant for a section it does not own. For every other kind this reduces
 * to exactly "Gaps".
 */
export function synthesisInstructionsFor(brief: SynthInput, persona?: NimbusPersonaToml): string {
  const names = reservedHeadingsFor(brief).map(bareHeading);
  const list = formatHeadingList(names);
  const pronoun = names.length === 1 ? "it" : "them";
  const lines = [
    "You are presenting structured findings from a Nimbus built-in agent.",
    "Rewrite the deterministic Markdown into a more readable brief.",
    "Rules:",
    "- Never invent evidence rows; only paraphrase or reorder what is already in the JSON.",
    "- Keep all section headings.",
    `- Do not write a ${list} section: ${names.length === 1 ? "it is" : "they are"} appended verbatim after your rewrite. The JSON still lists ${pronoun} so your prose does not contradict ${pronoun}.`,
    "- If the JSON contains zero ranked findings, say so plainly; do not pad.",
    "- Output Markdown only — no preamble, no code fences around the whole answer.",
  ];
  lines.push(...kindSpecificInstructions(brief));
  // Persona LAST, so a style directive can never be read as overriding a content rule above
  // it. D6 guarantees no persona directive tells the model to omit anything, so this cannot
  // weaken the reserved-heading rule regardless of position — the ordering is belt and braces.
  const directive = personaDirective(persona);
  if (directive !== "") lines.push("", `Style: ${directive}`);
  return lines.join("\n");
}

/**
 * Instructions only one kind needs. `incident_update` ships a placeholder lead the model must
 * REPLACE: without being told, a model rewrites the facts and leaves the placeholder, and the
 * owner's `--synthesize` gets no lead at all. The text it writes is sanitised and capped by
 * `update-synthesis/update-lead.ts`; it is never the update's facts.
 */
function kindSpecificInstructions(brief: SynthInput): string[] {
  if (brief.kind !== "incident_update") return [];
  return [
    `- Under \`${UPDATE_LEAD_HEADING}\`, replace the placeholder ${UPDATE_LEAD_NONE} with ONE plain paragraph of at most ${String(UPDATE_LEAD_MAX)} characters that summarises the facts under \`## Known so far\` for the reader. Plain sentences only: no lists, no links, no @-mentions, and no fact that is not in the JSON.`,
  ];
}

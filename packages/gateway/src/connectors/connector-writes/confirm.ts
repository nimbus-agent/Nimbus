// packages/gateway/src/connectors/connector-writes/confirm.ts
// The type-to-confirm text of a Wave 4 write (Phase 9.7 D0a, spec § 15.4, OR-W34-2/4/8). PURE: it
// renders the text the owner must type and decides nothing. The comparison of what the owner typed
// with this text lives in `engine/executor.ts` and nowhere else (static D41); this module is
// called from there only.
import { serviceOf } from "../../engine/service-of.ts";
import { isPlainObject } from "../../util/json-object.ts";
import {
  CONFIRM_MAX_LENGTH,
  type ConfirmSegment,
  isConfirmValueChar,
  parseConfirmTemplate,
} from "./confirm-template.ts";
import { k8sConfirmTarget } from "./k8s-manifest.ts";
import type { ConnectorWriteRow } from "./types.ts";

export type ConfirmRender =
  { readonly ok: true; readonly text: string } | { readonly ok: false; readonly reason: string };

/** The reason for a Wave 4 row that declares no confirmation target (fail closed). */
export const CONFIRM_NO_TARGET_REASON = "confirm: row declares no confirmation target";

/** The reason when a Wave 4 action does not name the row its type belongs to. */
export const CONFIRM_ROW_MISMATCH_REASON = "confirm: action does not name its own tool";

/** The last characters of an opaque id that the owner types (OR-W34-8). */
const TAIL_LENGTH = 8;

function refuse(reason: string): ConfirmRender {
  return { ok: false, reason: `confirm: ${reason}` };
}

/** The fixed line appended to a confirm prompt, so a client that ignores `confirmText` still shows it. */
export function confirmPromptLine(text: string): string {
  return `To approve, type exactly: ${text}`;
}

function isWhitespace(cp: number): boolean {
  return (
    cp === 0x20 ||
    (cp >= 0x09 && cp <= 0x0d) ||
    cp === 0x85 ||
    cp === 0xa0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000
  );
}

/** Trimmed, with each internal whitespace run collapsed to one space (the raw value must equal it: `scalarText`). Linear, no regular expression. */
function normaliseValue(s: string): string {
  let out = "";
  let pendingSpace = false;
  for (const ch of s) {
    if (isWhitespace(ch.codePointAt(0) ?? 0)) {
      pendingSpace = out !== "";
      continue;
    }
    if (pendingSpace) out += " ";
    pendingSpace = false;
    out += ch;
  }
  return out;
}

/**
 * One scalar (a non-empty string or a finite number) as text, or undefined. The text must be the
 * value the connector receives, character for character: a string whose normalised form differs
 * from itself (a leading or trailing space, a doubled space, a tab, a no-break space or any other
 * whitespace but one interior ASCII space) is refused, because `deploy prod` and `deploy  prod`
 * would otherwise show and be typed as the same text yet dispatch as two different targets.
 */
function scalarText(v: unknown): string | undefined {
  let raw: string;
  if (typeof v === "string") raw = v;
  else if (typeof v === "number" && Number.isFinite(v)) raw = String(v);
  else return undefined;
  const text = normaliseValue(raw);
  return text === "" || text !== raw ? undefined : text;
}

/** True when a character is a letter or digit (the only characters a separator may share with a value). */
function isAlnum(ch: string): boolean {
  const cp = ch.codePointAt(0) ?? 0;
  return (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a);
}

/**
 * The literal text that FOLLOWS a field, or undefined when nothing does (the field ends the
 * template). Only that text can be confused with the end of the field's value: the text before a
 * field is known when the confirm text is read left to right, and each field ends at the FIRST
 * occurrence of its following text (D1; round 2 of the review: trailing literal text after the
 * last field counts too).
 */
function followingText(segments: readonly ConfirmSegment[], i: number): string | undefined {
  const next = segments[i + 1];
  return next?.kind === "text" ? next.text : undefined;
}

/**
 * True when a value could be mistaken for the text that follows it: it holds that text whole, or
 * any non-alphanumeric character of it. A field with no following text is not constrained here.
 */
function holdsSeparator(value: string, following: string | undefined): boolean {
  if (following === undefined) return false;
  if (value.includes(following)) return true;
  for (const ch of following) if (!isAlnum(ch) && value.includes(ch)) return true;
  return false;
}

/** A field's value: a scalar, or an array of scalars joined with single spaces in input order (a comma is outside the confirm character set). An array element holding a space would read as two elements: refused. */
function valueText(v: unknown, following: string | undefined): string | undefined {
  if (!Array.isArray(v)) {
    const t = scalarText(v);
    return t === undefined || holdsSeparator(t, following) ? undefined : t;
  }
  if (v.length === 0) return undefined;
  const parts: string[] = [];
  for (const el of v as unknown[]) {
    const t = scalarText(el);
    if (t === undefined || t.includes(" ") || holdsSeparator(t, following)) return undefined;
    parts.push(t);
  }
  return parts.join(" ");
}

function lastCharacters(s: string): string {
  const chars = [...s];
  return chars.length <= TAIL_LENGTH ? s : chars.slice(-TAIL_LENGTH).join("");
}

function fieldText(
  seg: Extract<ConfirmSegment, { kind: "field" }>,
  input: Record<string, unknown>,
  following: string | undefined,
): string | undefined {
  if (!Object.hasOwn(input, seg.name)) return undefined;
  const value = valueText(input[seg.name], following);
  if (value === undefined) return undefined;
  const shown = seg.tail8 ? lastCharacters(value) : value;
  // The reader splits at the FIRST occurrence of the following text, so the shown value followed
  // by it must not read earlier (an overlap such as "ab" before "aba"). Exact, whatever the text.
  if (following !== undefined && `${shown}${following}`.indexOf(following) !== shown.length) {
    return undefined;
  }
  return shown;
}

/**
 * The text the owner types to approve a Wave 4 write: `<service>/<rendered template>`. Each value
 * must already be its own normalised form (no leading, trailing or doubled space, no other whitespace: else a refusal); the whole text must be printable ASCII letters, digits,
 * space and `_ - . /  : # @ ! = + '` and 1 to {@link CONFIRM_MAX_LENGTH} characters. Anything else (an
 * unset, empty, boolean, object or null value, a non-ASCII target, a long target) is a refusal,
 * never a truncation or an escape: an unspeakable target is not confirmed.
 */
export function renderConfirmText(row: ConnectorWriteRow, input: unknown): ConfirmRender {
  if (row.confirm === undefined) return { ok: false, reason: CONFIRM_NO_TARGET_REASON };
  if (!isPlainObject(input)) return refuse("the tool input is not an object");
  const alt = row.confirm.whenUnset;
  const template =
    alt !== undefined && input[alt.field] === undefined ? alt.template : row.confirm.template;
  const parsed = parseConfirmTemplate(template);
  if (!parsed.ok) return refuse(`template ${parsed.reason}`);
  // D3a: a derived `{target}` is computed from the gateway's own parse, replacing any caller field.
  const values: Record<string, unknown> =
    row.confirm.derive === "k8s-target" ? { ...input, target: k8sConfirmTarget(input) } : input;
  let text = `${serviceOf(row.actionType)}/`;
  for (const [i, seg] of parsed.segments.entries()) {
    if (seg.kind === "text") {
      text += seg.text;
      continue;
    }
    const value = fieldText(seg, values, followingText(parsed.segments, i));
    if (value === undefined) return refuse(`field ${seg.name} is not a usable value`);
    text += value;
  }
  for (const ch of text) {
    if (!isConfirmValueChar(ch.codePointAt(0) ?? 0)) {
      return refuse("the target has characters that cannot be typed");
    }
  }
  if (text.length > CONFIRM_MAX_LENGTH) return refuse("the target is too long to type");
  return { ok: true, text };
}

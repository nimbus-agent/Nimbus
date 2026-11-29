/**
 * The generic consent prompt's `Details:` block as labelled lines (OR-P2-NOTTY, P2-19). It replaces
 * `Details: {"beforeTs":1480600846409}` (a JSON blob, wrapped mid-word, with an epoch for a date)
 * with one fact per line. It carries every fact the JSON did: a value is never dropped, summarised
 * or reordered by importance, and an epoch-millisecond field is shown as an ISO date, which is the
 * same fact in a readable form.
 *
 * It is DISPLAY text for the local owner's terminal and must stay as safe as the JSON it replaces:
 * `JSON.stringify` could not forge a line, move the cursor or reorder a line, so a string that has a
 * control character, a newline or a bidi override is JSON-quoted here and then has what JSON leaves
 * raw replaced. A plain string is shown as it is; a string inside a list is always quoted. User-MCP
 * calls (I42) and a user-MCP server registration (`connector.addMcp`: the exact command and args
 * that will be spawned) keep the verbatim JSON line: the owner approves the exact input.
 */

/** What `JSON.stringify` leaves raw that a terminal still acts on (see `consent-display.ts`). */
const UNSAFE_AFTER_JSON = /[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
/** Any character a plain (unquoted) value or key may not hold. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const NEEDS_QUOTING = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069"]/;
const PLAIN_KEY = /^[A-Za-z_$][\w$.-]*$/;
/** A field named like a timestamp: `beforeTs`, `createdAt`, `timestamp`. */
const EPOCH_KEY = /(?:Ts|At|timestamp|Timestamp)$/;
/** Epoch milliseconds from 2000 to 2100: outside it a number is not read as a date. */
const EPOCH_MS_MIN = 946_684_800_000;
const EPOCH_MS_MAX = 4_102_444_800_000;
const MAX_DEPTH = 6;
const INDENT = "  ";

function quoted(s: string): string {
  return JSON.stringify(s).replace(UNSAFE_AFTER_JSON, "?");
}

function plainOrQuoted(s: string): string {
  if (s === "") return '""';
  return NEEDS_QUOTING.test(s) ? quoted(s) : s;
}

function keyLabel(k: string): string {
  return PLAIN_KEY.test(k) ? k : quoted(k);
}

function isEpochMs(key: string, v: unknown): v is number {
  return (
    typeof v === "number" &&
    EPOCH_KEY.test(key) &&
    Number.isInteger(v) &&
    v >= EPOCH_MS_MIN &&
    v <= EPOCH_MS_MAX
  );
}

function scalarText(key: string, v: unknown): string | undefined {
  if (v === null) return "null";
  if (typeof v === "string") return plainOrQuoted(v);
  if (typeof v === "boolean") return String(v);
  if (typeof v === "number") return isEpochMs(key, v) ? new Date(v).toISOString() : String(v);
  return undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `shown` is the label already made safe to print; `key` is the raw name, for the epoch rule. */
function valueLines(key: string, shown: string, v: unknown, depth: number, pad: string): string[] {
  const label = `${pad}${shown}:`;
  const scalar = scalarText(key, v);
  if (scalar !== undefined) return [`${label} ${scalar}`];
  if (depth >= MAX_DEPTH) return [`${label} ${quoted(JSON.stringify(v) ?? "undefined")}`];
  if (Array.isArray(v)) {
    if (v.length === 0) return [`${label} []`];
    // A string element is always JSON-quoted, so `["a, b"]` and `["a", "b"]` cannot read alike.
    const scalars = v.map((e) => (typeof e === "string" ? quoted(e) : scalarText(key, e)));
    if (scalars.every((s): s is string => s !== undefined))
      return [`${label} ${scalars.join(", ")}`];
    return [
      label,
      ...v.flatMap((e, i) => valueLines(key, `item ${String(i + 1)}`, e, depth + 1, pad + INDENT)),
    ];
  }
  if (isRecord(v)) {
    const entries = Object.entries(v);
    if (entries.length === 0) return [`${label} {}`];
    return [
      label,
      ...entries.flatMap(([k, e]) => valueLines(k, keyLabel(k), e, depth + 1, pad + INDENT)),
    ];
  }
  // `undefined`, a function or a symbol cannot come from JSON; say so rather than drop the key.
  return [`${label} (not displayable)`];
}

/** `Details:` followed by one indented, labelled line per fact of `payload`. */
export function consentDetailsLines(payload: Record<string, unknown> | undefined): string[] {
  const entries = Object.entries(payload ?? {});
  return ["Details:", ...entries.flatMap(([k, v]) => valueLines(k, keyLabel(k), v, 0, INDENT))];
}

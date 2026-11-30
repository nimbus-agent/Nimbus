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
 * raw replaced. A plain word is shown as it is; a string that could read as another type ("false", "null", "1",
 * "[1]", "{}", a date) is quoted, and so is every string inside a list, which is bracketed. User-MCP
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

/** `true`, `false` and `null` are the words a boolean or a null prints as. */
const LITERAL_WORD = /^(?:true|false|null)$/;
/** A string that opens like a date prints like an epoch-millisecond field does. */
const DATE_LIKE = /^\d{4}-\d{2}-\d{2}/;

/**
 * Whether a string, printed bare, could be read as a value of another type: a boolean, null, a
 * number, a date, or a list or object (`[1]`, `{}`). Such a string is quoted so `{a:"false"}` and
 * `{a:false}` cannot render alike. A plain word ("nimbus", "api.example.com") stays bare.
 */
function readsAsAnotherType(s: string): boolean {
  if (LITERAL_WORD.test(s) || DATE_LIKE.test(s)) return true;
  if (s.trim() !== "" && !Number.isNaN(Number(s))) return true;
  return s.startsWith("[") || s.startsWith("{");
}

function plainOrQuoted(s: string): string {
  if (s === "") return '""';
  if (NEEDS_QUOTING.test(s) || s !== s.trim() || readsAsAnotherType(s)) return quoted(s);
  return s;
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
    // A string element is always JSON-quoted, so `["a, b"]` and `["a", "b"]` cannot read alike, and
    // the list is bracketed, so `{a:[1]}` and `{a:1}` cannot either.
    const scalars = v.map((e) => (typeof e === "string" ? quoted(e) : scalarText(key, e)));
    if (scalars.every((s): s is string => s !== undefined))
      return [`${label} [${scalars.join(", ")}]`];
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

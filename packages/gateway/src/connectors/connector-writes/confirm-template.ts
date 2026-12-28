// packages/gateway/src/connectors/connector-writes/confirm-template.ts
// The declaration side of a type-to-confirm target (Phase 9.7 D0a): parsing a row's confirm
// template, the character set a confirm text may use and the sensitive-name check. Pure, no
// imports. Hand-scanned, no regular expression, because a template and a field name are checked
// at declaration but the same scanners read test input of any length.

/** The longest confirm text, in characters. Checked once, in `renderConfirmText`. */
export const CONFIRM_MAX_LENGTH = 200;

/** One piece of a parsed confirm template. */
export type ConfirmSegment =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "field"; readonly name: string; readonly tail8: boolean };

export type ConfirmTemplateParse =
  | { readonly ok: true; readonly segments: readonly ConfirmSegment[] }
  | { readonly ok: false; readonly reason: string };

/**
 * A character a confirm text may hold: printable ASCII letters, digits, space and `_ - . /  : # @ ! =`.
 * `=` is allowed in a VALUE only (a real Graph event id ends in base64 padding, `...AAA=`): a template's
 * literal text may not contain it ({@link textOk}), so no separator is ever an `=`.
 * Everything else (controls, bidi marks, non-ASCII, brackets) is refused, so what the
 * owner types is exactly what the prompt shows.
 */
export function isConfirmChar(cp: number): boolean {
  return (
    (cp >= 0x30 && cp <= 0x39) || // 0-9
    (cp >= 0x41 && cp <= 0x5a) || // A-Z
    (cp >= 0x61 && cp <= 0x7a) || // a-z
    cp === 0x20 || // space
    cp === 0x5f || // _
    cp === 0x2d || // -
    cp === 0x2e || // .
    cp === 0x2f || // /
    cp === 0x5c || // backslash (a Windows path)
    cp === 0x3a || // :
    cp === 0x23 || // #
    cp === 0x40 || // @
    cp === 0x21 || // !
    cp === 0x3d // = (values only; see above)
  );
}

/**
 * A character a VALUE in a confirm text may hold: {@link isConfirmChar}, and the `+` and `'` that
 * real logins have (`sam+admin@`, `o'connor@`). Neither may stand in a template's own text.
 */
export function isConfirmValueChar(cp: number): boolean {
  return isConfirmChar(cp) || cp === 0x2b || cp === 0x27;
}

function isLetter(cp: number): boolean {
  return (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a);
}

function isDigit(cp: number): boolean {
  return cp >= 0x30 && cp <= 0x39;
}

/** `[A-Za-z_][A-Za-z0-9_]*`, scanned. */
function isFieldName(name: string): boolean {
  if (name === "") return false;
  for (let i = 0; i < name.length; i++) {
    const cp = name.codePointAt(i) ?? 0;
    const ok = isLetter(cp) || cp === 0x5f || (i > 0 && isDigit(cp));
    if (!ok) return false;
  }
  return true;
}

function textOk(text: string): boolean {
  for (const ch of text) {
    if (ch === "=" || !isConfirmChar(ch.codePointAt(0) ?? 0)) return false;
  }
  return true;
}

/** The only placeholder modifier: the last 8 characters of an opaque id (OR-W34-8). */
const TAIL8 = "tail8";

type PlaceholderParse = { ok: true; name: string; tail8: boolean } | { ok: false; reason: string };

/** One placeholder body (the text between the braces): a field name and an optional modifier. */
function parsePlaceholder(inner: string): PlaceholderParse {
  if (inner.includes("{")) return { ok: false, reason: "has a nested {" };
  const colon = inner.indexOf(":");
  const name = colon === -1 ? inner : inner.slice(0, colon);
  const modifier = colon === -1 ? undefined : inner.slice(colon + 1);
  if (!isFieldName(name))
    return { ok: false, reason: `has a placeholder {${inner}} with a bad name` };
  if (modifier !== undefined && modifier !== TAIL8) {
    return { ok: false, reason: `has a placeholder {${inner}} with an unknown modifier` };
  }
  return { ok: true, name, tail8: modifier === TAIL8 };
}

/** Splits a template into segments; the first structural refusal wins. */
function scanSegments(
  template: string,
): { ok: true; segments: ConfirmSegment[] } | { ok: false; reason: string } {
  const segments: ConfirmSegment[] = [];
  let text = "";
  let i = 0;
  while (i < template.length) {
    const ch = template.charAt(i);
    if (ch === "}") return { ok: false, reason: "has a stray }" };
    if (ch !== "{") {
      text += ch;
      i++;
      continue;
    }
    const close = template.indexOf("}", i + 1);
    if (close === -1) return { ok: false, reason: "has an unclosed {" };
    const ph = parsePlaceholder(template.slice(i + 1, close));
    if (!ph.ok) return ph;
    if (text !== "") segments.push({ kind: "text", text });
    text = "";
    segments.push({ kind: "field", name: ph.name, tail8: ph.tail8 });
    i = close + 1;
  }
  if (text !== "") segments.push({ kind: "text", text });
  return { ok: true, segments };
}

/**
 * Parses `{field}` / `{field:tail8}` placeholders between literal text. Refuses a template with no
 * placeholder, an unclosed or stray brace, a nested brace, a name that is not an identifier, an
 * unknown modifier, two adjacent placeholders, and literal text outside {@link isConfirmChar}.
 */
export function parseConfirmTemplate(template: string): ConfirmTemplateParse {
  const scanned = scanSegments(template);
  if (!scanned.ok) return scanned;
  const { segments } = scanned;
  if (!segments.some((s) => s.kind === "field"))
    return { ok: false, reason: "names no placeholder" };
  for (let i = 1; i < segments.length; i++) {
    // Two fields with no literal between them make the text non-injective: ("ab","c") and
    // ("a","bc") would render the same.
    if (segments[i]?.kind === "field" && segments[i - 1]?.kind === "field") {
      return { ok: false, reason: "has two adjacent placeholders" };
    }
  }
  for (const s of segments) {
    if (s.kind === "text" && !textOk(s.text)) {
      return { ok: false, reason: "has literal text outside the confirm character set" };
    }
  }
  return { ok: true, segments };
}

/** The distinct field names a template names, first use first. */
export function confirmTemplateKeys(segments: readonly ConfirmSegment[]): string[] {
  const out: string[] = [];
  for (const s of segments) {
    if (s.kind === "field" && !out.includes(s.name)) out.push(s.name);
  }
  return out;
}

const SENSITIVE_WORDS: ReadonlySet<string> = new Set([
  "key",
  "keys",
  "token",
  "tokens",
  "secret",
  "secrets",
  "password",
  "passwords",
  "credential",
  "credentials",
  "bearer",
  "auth",
  "authorization",
]);

function isUpper(ch: string): boolean {
  return ch >= "A" && ch <= "Z";
}

function isLower(ch: string): boolean {
  return ch >= "a" && ch <= "z";
}

/** Whether a new word starts at `name[i]`: lower-to-upper, or the last capital of an acronym run. */
function startsWord(name: string, i: number): boolean {
  const ch = name.charAt(i);
  if (!isUpper(ch)) return false;
  const prev = i > 0 ? name.charAt(i - 1) : "";
  const next = i + 1 < name.length ? name.charAt(i + 1) : "";
  const prevLower = isLower(prev) || (prev >= "0" && prev <= "9");
  return prevLower || (isUpper(prev) && isLower(next));
}

/**
 * The words of an identifier: split at `_`, `-` and every lower-to-upper camelCase boundary, and
 * before the last capital of an acronym run (`APIKey` is `API`, `Key`). Lowercased.
 */
function nameParts(name: string): string[] {
  const parts: string[] = [];
  let cur = "";
  for (let i = 0; i < name.length; i++) {
    const ch = name.charAt(i);
    const separator = ch === "_" || ch === "-";
    if (separator || (cur !== "" && startsWord(name, i))) {
      if (cur !== "") parts.push(cur);
      cur = "";
    }
    if (!separator) cur += ch;
  }
  if (cur !== "") parts.push(cur);
  return parts.map((p) => p.toLowerCase());
}

/**
 * Whether a field name looks like a credential: key, token, secret, password, credential, bearer
 * or auth, as the whole name or as one word of it (`apiKey`, `access_token`). `author` and
 * `keywords` are not: the check is by word, never by substring. A confirm text is shown on every
 * door, so a placeholder that could hold a credential is refused at declaration, whether or not
 * the row has a preview template that marks the field secret.
 */
export function isSensitiveFieldName(name: string): boolean {
  return nameParts(name).some((p) => SENSITIVE_WORDS.has(p));
}

/**
 * The confirm placeholders, by row, whose name holds a credential word but whose value is an object
 * identifier the vendor issues, never a credential. Vantage names every object by a "token"
 * (`bdgt_…` for a budget), and the owner ruled (connectors 0.31.0) that a budget update or delete is
 * confirmed on the budget's whole token, as every other cloud's budget write is on its whole name.
 * The connector's schema takes the value only as `[A-Za-z0-9_-]{1,64}` (`tokenArg`), which
 * `vantage-cost-rows.test.ts` pins against the installed source. Keyed by tool id, so the exemption
 * reaches no other row and no other field; a field the row's preview marks secret is refused anyway.
 */
export const IDENTIFIER_PLACEHOLDERS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  vantage_budget_update: Object.freeze(["budgetToken"]),
  vantage_budget_delete: Object.freeze(["budgetToken"]),
});

/**
 * Whether a confirm placeholder of row `toolId` looks like a credential: {@link isSensitiveFieldName},
 * unless {@link IDENTIFIER_PLACEHOLDERS} names that exact field for that exact row.
 */
export function isCredentialLikePlaceholder(toolId: string, name: string): boolean {
  if (!isSensitiveFieldName(name)) return false;
  const exempt = Object.hasOwn(IDENTIFIER_PLACEHOLDERS, toolId)
    ? IDENTIFIER_PLACEHOLDERS[toolId]
    : undefined;
  return !exempt?.includes(name);
}

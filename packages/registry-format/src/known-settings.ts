/**
 * Which settings in a `nimbus.toml` file nothing reads, and which yes/no settings hold something else
 * than `true` or `false`, which their readers pass over. The gateway judges whole files with this
 * (`config.validate`); `nimbus config set` asks about one key with no gateway. A result carries
 * table and key names only, never a value.
 */

import {
  continueValue,
  type HeaderLine,
  type OpenValue,
  parseEntry,
  parseHeader,
} from "./known-settings-lines.ts";
import { ANY_KEY, KNOWN_SETTINGS, type KnownSetting } from "./known-settings-list.ts";
import { isSwitch, isSwitchValue } from "./known-switches.ts";

export {
  ANY_KEY,
  KNOWN_SETTINGS,
  type KnownSetting,
  type NameMatch,
} from "./known-settings-list.ts";

export type UnknownSetting =
  | ({ readonly kind: "table"; readonly suggestion?: HeaderLine } & HeaderLine)
  | ({ readonly kind: "key"; readonly key: string; readonly suggestion?: string } & HeaderLine)
  | ({ readonly kind: "switch"; readonly key: string } & HeaderLine)
  | { readonly kind: "root-key"; readonly key: string }
  | { readonly kind: "malformed"; readonly after: HeaderLine | null };

/** Root keys Nimbus itself wrote: older versions asked for the first, `profile create` writes both. */
const WRITTEN_ROOT_KEYS: ReadonlySet<string> = new Set(["schema_version", "profile_name"]);

function prefixOf(entry: KnownSetting): string | undefined {
  return entry.header.endsWith(".*") ? entry.header.slice(0, -1) : undefined;
}

/** What follows a wildcard entry's prefix, or undefined when `header` is not under it. */
function chosenName(entry: KnownSetting, header: string): string | undefined {
  const prefix = prefixOf(entry);
  if (prefix === undefined || !header.startsWith(prefix)) return undefined;
  const rest = header.slice(prefix.length);
  return rest.trim() === "" ? undefined : rest;
}

function isHeaderOf(entry: KnownSetting, header: string): boolean {
  if (entry.match === undefined) return entry.header === header;
  const rest = chosenName(entry, header);
  if (rest === undefined) return false;
  if (entry.match === "quoted")
    return rest.length > 2 && rest.startsWith('"') && rest.endsWith('"');
  return entry.match === "rest" || /^(?:"\d+"|\d+)$/.test(rest);
}

/** The same name in double quotes, for a table its loader reads only that way. */
function quotedForm(header: string): HeaderLine | undefined {
  for (const entry of KNOWN_SETTINGS) {
    const rest = entry.match === "quoted" ? chosenName(entry, header)?.trim() : undefined;
    if (rest === undefined || rest.includes('"')) continue;
    const name =
      rest.length > 1 && rest.startsWith("'") && rest.endsWith("'") ? rest.slice(1, -1) : rest;
    if (name === "") return undefined;
    return { header: `${prefixOf(entry) ?? ""}"${name}"`, isArray: entry.array };
  }
  return undefined;
}

/** Changes of one character that turn `a` into `b`. */
function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const change = (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      next.push(Math.min(change, (row[j] ?? 0) + 1, (next[j - 1] ?? 0) + 1));
    }
    row = next;
  }
  return row[b.length] ?? 0;
}

/** The one nearest known name; none when two are as near, or for a name of one character. */
function nearest(name: string, known: readonly string[]): string | undefined {
  if (name.length < 2) return undefined;
  let best = name.length < 4 ? 2 : 3;
  let found: string[] = [];
  for (const candidate of new Set(known)) {
    const d = distance(name, candidate);
    if (d > best) continue;
    if (d < best) found = [];
    best = d;
    found.push(candidate);
  }
  const limit = name.length < 4 ? 1 : 2;
  return found.length === 1 && best <= limit ? found[0] : undefined;
}

function nearestTable(at: HeaderLine): HeaderLine | undefined {
  const plain = KNOWN_SETTINGS.filter((e) => e.match === undefined);
  const header = nearest(
    at.header,
    plain.map((e) => e.header),
  );
  if (header === undefined) return undefined;
  const forms = plain.filter((e) => e.header === header);
  const form = forms.find((e) => e.array === at.isArray) ?? forms[0];
  return form === undefined ? undefined : { header, isArray: form.array };
}

/** The table's entry, or the result that says there is no such table. */
function findTable(at: HeaderLine): KnownSetting | UnknownSetting {
  const matches = KNOWN_SETTINGS.filter((e) => isHeaderOf(e, at.header));
  const found = matches.find((e) => e.array === at.isArray);
  if (found !== undefined) return found;
  const suggestion =
    matches.length > 0
      ? { header: at.header, isArray: !at.isArray }
      : (quotedForm(at.header) ?? nearestTable(at));
  return { kind: "table", ...at, ...(suggestion === undefined ? {} : { suggestion }) };
}

function unquoted(key: string): string {
  return /^(?:"[^"]*"|'[^']*')$/.test(key) ? key.slice(1, -1) : key;
}

/** `written` as the table's loader names it, when the table has no such key. */
function judgeKey(
  entry: KnownSetting,
  at: HeaderLine,
  written: string,
): UnknownSetting | undefined {
  if (entry.keys === ANY_KEY) return undefined;
  const first = entry.dottedKeys === true ? (written.split(".")[0] ?? "").trim() : written;
  const key = entry.toml === true ? unquoted(first) : first;
  if (entry.keys.includes(key)) return undefined;
  const suggestion = nearest(key, entry.keys);
  return { kind: "key", ...at, key, ...(suggestion === undefined ? {} : { suggestion }) };
}

/** A yes/no setting whose value its reader passes over, so the setting keeps its default. */
function judgeValue(
  entry: KnownSetting,
  at: HeaderLine,
  written: string,
  value: string,
): UnknownSetting | undefined {
  const key = entry.toml === true ? unquoted(written) : written;
  if (!isSwitch(entry.header, key) || isSwitchValue(value)) return undefined;
  return { kind: "switch", ...at, key };
}

/** The same about one plain table, key and value, the value as it would stand in the file. */
export function unreadSwitch(
  header: string,
  key: string,
  value: string,
): UnknownSetting | undefined {
  const at = { header: header.trim(), isArray: false };
  const table = findTable(at);
  return "kind" in table ? undefined : judgeValue(table, at, key.trim(), value);
}

/** The same question for one plain table and key, both trimmed as the file reader trims them. */
export function unknownSetting(header: string, key: string): UnknownSetting | undefined {
  const name = header.trim();
  const at = { header: name, isArray: false };
  const read = parseHeader(`[${name}]`);
  if (read?.header !== name || read.isArray) return { kind: "table", ...at };
  const table = findTable(at);
  return "kind" in table ? table : judgeKey(table, at, key.trim());
}

/** Where the lines being read belong: above every header, in a known table, or nowhere judged. */
type Place = { readonly at: HeaderLine; readonly entry: KnownSetting } | "root" | "skipped";

type Reading = {
  place: Place;
  last: HeaderLine | null;
  open: OpenValue;
  readonly found: UnknownSetting[];
};

function enterSection(reading: Reading, line: string): void {
  reading.open = null;
  reading.place = "skipped";
  const at = parseHeader(line);
  if (at === undefined) {
    reading.found.push({ kind: "malformed", after: reading.last });
    return;
  }
  reading.last = at;
  const table = findTable(at);
  if ("kind" in table) reading.found.push(table);
  else reading.place = { at, entry: table };
}

function judgeEntry(place: Place, key: string, value: string): UnknownSetting | undefined {
  if (place === "skipped") return undefined;
  if (place !== "root") {
    return judgeKey(place.entry, place.at, key) ?? judgeValue(place.entry, place.at, key, value);
  }
  return WRITTEN_ROOT_KEYS.has(key) ? undefined : { kind: "root-key", key };
}

function readEntryLine(reading: Reading, line: string): void {
  if (reading.open !== null) {
    const next = continueValue(reading.open, line);
    reading.open = next.open;
    if (next.inside) return;
  }
  const entry = parseEntry(line);
  if (entry === undefined) return;
  reading.open = entry.open;
  if (entry.key === undefined) return;
  const unknown = judgeEntry(reading.place, entry.key, entry.value);
  if (unknown !== undefined) reading.found.push(unknown);
}

/**
 * A line of a text over many lines. The gateway takes one that starts with `[` for a header, so what
 * follows is lost; that is reported once, and never with the line, which is a value.
 */
function readTextLine(reading: Reading, line: string): void {
  if (line.startsWith("[") && reading.place !== "skipped") {
    reading.found.push({ kind: "malformed", after: reading.last });
    reading.place = "skipped";
  }
  readEntryLine(reading, line);
}

/** Every table, key and yes/no value in one file's text that nothing reads. */
export function unknownSettings(text: string): UnknownSetting[] {
  const reading: Reading = { place: "root", last: null, open: null, found: [] };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (reading.open !== null && reading.open.quote !== "") readTextLine(reading, line);
    else if (line === "" || line.startsWith("#")) continue;
    else if (line.startsWith("[")) enterSection(reading, line);
    else readEntryLine(reading, line);
  }
  return reading.found;
}

const UNREADABLE = "(unreadable name)";
const HIDDEN_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const BARE_KEY = /^[A-Za-z0-9_.-]+$/;

function readable(name: string): boolean {
  return name.length <= 80 && !HIDDEN_CHARS.test(name);
}

function shownHeader(at: HeaderLine): string {
  const name = readable(at.header) ? at.header : UNREADABLE;
  return at.isArray ? `[[${name}]]` : `[${name}]`;
}

function shownKey(key: string): string {
  return readable(key) && BARE_KEY.test(key) ? key : UNREADABLE;
}

function tableText(u: UnknownSetting & { readonly kind: "table" }): string {
  const text = `there is no section ${shownHeader(u)}`;
  const { suggestion } = u;
  if (suggestion === undefined || !readable(u.header) || !readable(suggestion.header)) return text;
  return `${text}; did you mean ${shownHeader(suggestion)}?`;
}

/** The one wording both programs show. */
export function formatUnknownSetting(u: UnknownSetting): string {
  if (u.kind === "table") return tableText(u);
  if (u.kind === "root-key") {
    return `"${shownKey(u.key)}" stands outside every section, so nothing reads it`;
  }
  if (u.kind === "malformed") {
    const where = u.after === null ? "at the start of the file" : `after ${shownHeader(u.after)}`;
    return `a line that starts with "[" is not a section header, so the lines under it are not read (${where})`;
  }
  if (u.kind === "switch") {
    return `${shownHeader(u)} ${shownKey(u.key)} takes true or false; what stands there is not read`;
  }
  const text = `${shownHeader(u)} has no setting "${shownKey(u.key)}"`;
  return u.suggestion === undefined ? text : `${text}; did you mean "${u.suggestion}"?`;
}

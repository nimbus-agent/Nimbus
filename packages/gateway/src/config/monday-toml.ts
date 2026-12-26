/**
 * `[monday]` - `daily_calls`, how many monday.com API calls the sync may make a day (default: a
 * fifth of the account's limit), and `[monday.boards."<board id>"]` with `status`, `owner` and
 * `due`: the column id to read on that board, or `"none"`.
 *
 * A bad value is reported through `onFallback` and left out; it is never clamped.
 */

import {
  layeredConfigText,
  type SectionFallbackSink,
  sectionFallbackSink,
} from "./layered-config.ts";
import {
  isTableHeader,
  parseIntDec,
  parseString,
  splitKeyValue,
  stripComment,
} from "./toml-primitives.ts";

export type MondayColumnOverride = {
  readonly status?: string;
  readonly owner?: string;
  readonly due?: string;
};

export type NimbusMondayToml = {
  readonly dailyCalls?: number;
  readonly boards: ReadonlyMap<string, MondayColumnOverride>;
};

export const MONDAY_DAILY_CALLS_MAX = 100_000;

export const DEFAULT_MONDAY_CONFIG: NimbusMondayToml = Object.freeze({
  boards: new Map<string, MondayColumnOverride>(),
});

const BOARD_HEADER = /^\[monday\.boards\.(?:"(\d+)"|(\d+))\]$/;

type Section = { kind: "none" } | { kind: "root" } | { kind: "board"; id: string };

function sectionOf(header: string): Section {
  if (header === "[monday]") return { kind: "root" };
  const board = BOARD_HEADER.exec(header);
  const id = board?.[1] ?? board?.[2];
  return id === undefined ? { kind: "none" } : { kind: "board", id };
}

function readDailyCalls(raw: string, report: (msg: string) => void): number | undefined {
  const n = parseIntDec(raw.trim());
  if (n !== undefined && n >= 1 && n <= MONDAY_DAILY_CALLS_MAX) return n;
  report(
    `[monday].daily_calls must be a whole number 1..${String(MONDAY_DAILY_CALLS_MAX)} (got: ${raw}); using a fifth of the account's limit`,
  );
  return undefined;
}

const isRole = (key: string): key is keyof MondayColumnOverride =>
  key === "status" || key === "owner" || key === "due";

/** One key of a `[monday.boards."<id>"]` table; an unknown key or an empty value is left out. */
function readBoardKey(
  boards: Map<string, MondayColumnOverride>,
  id: string,
  key: string,
  raw: string,
): void {
  const value = parseString(raw).trim();
  if (isRole(key) && value !== "") boards.set(id, { ...boards.get(id), [key]: value });
}

/** The `key = value` lines of the `[monday]` tables, each with the table it stands in. */
function* mondayLines(source: string): Generator<{ section: Section; key: string; raw: string }> {
  let section: Section = { kind: "none" };
  for (const line of source.split(/\r?\n/)) {
    const trimmed = stripComment(line).trim();
    if (isTableHeader(trimmed)) {
      section = sectionOf(trimmed);
      continue;
    }
    const kv = splitKeyValue(trimmed);
    if (kv !== undefined) yield { section, key: kv.key, raw: kv.valRaw };
  }
}

export function parseNimbusTomlMonday(
  source: string,
  onFallback?: SectionFallbackSink,
): NimbusMondayToml {
  const boards = new Map<string, MondayColumnOverride>();
  let dailyCalls: number | undefined;
  for (const { section, key, raw } of mondayLines(source)) {
    if (section.kind === "board") readBoardKey(boards, section.id, key, raw);
    else if (section.kind === "root" && key === "daily_calls") {
      dailyCalls = readDailyCalls(raw, (msg) => onFallback?.(msg));
    }
  }
  return Object.freeze({ ...(dailyCalls === undefined ? {} : { dailyCalls }), boards });
}

export function loadNimbusMondayFromConfigDir(configDir: string): NimbusMondayToml {
  const raw = layeredConfigText(configDir);
  if (raw === null) return DEFAULT_MONDAY_CONFIG;
  return parseNimbusTomlMonday(raw, sectionFallbackSink(configDir, "monday"));
}

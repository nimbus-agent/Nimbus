/** The `/` commands: which line is one, what the menu offers, and the lists the local ones print. */
import { stripTerminalText } from "../lib/strip-terminal-text.ts";
import {
  type ConnectorRow,
  parseConnectors,
  parseWatchers,
  type WatcherRow,
} from "./status-data.ts";
import type { IpcPollState } from "./useIpcPoll.ts";

export const COMMANDS = [
  { name: "help", summary: "keys and commands" },
  { name: "connectors", summary: "connectors, problems first" },
  { name: "watchers", summary: "watchers and their last fire" },
  { name: "standup", summary: "what you did in the last 24 hours" },
  { name: "clear", summary: "start a new conversation" },
  { name: "exit", summary: "leave nimbus tui" },
] as const;

export type Command = (typeof COMMANDS)[number];
export type CommandName = Command["name"];

/** The commands that need no gateway. */
export const LOCAL_COMMANDS: ReadonlySet<CommandName> = new Set(["help", "clear", "exit"]);

/** The name in a line that is a command line, known or not; `/etc/hosts` and `/help me` are not. */
export function commandWord(line: string): string | null {
  const word = /^\/([a-z]+)$/u.exec(line.trim());
  return word?.[1] ?? null;
}

export function findCommand(name: string): Command | undefined {
  return COMMANDS.find((c) => c.name === name);
}

/** What the menu lists for the text in the box; nothing when the text cannot become a command. */
export function menuItems(text: string): readonly Command[] {
  const line = text.trim();
  if (!/^\/[a-z]*$/u.test(line)) {
    return [];
  }
  return COMMANDS.filter((c) => c.name.startsWith(line.slice(1)));
}

export interface MenuRow {
  readonly text: string;
  readonly selected: boolean;
}

function nameColumn(command: Command): string {
  return `/${command.name}`.padEnd(13);
}

/** At most `max` rows of the menu, around the selected one. */
export function menuRows(items: readonly Command[], selected: number, max: number): MenuRow[] {
  const shown = Math.max(1, max);
  const first = Math.min(Math.max(0, selected - shown + 1), Math.max(0, items.length - shown));
  return items.slice(first, first + shown).map((item, i) => {
    const marked = first + i === selected;
    return { text: `${marked ? "❯" : " "} ${nameColumn(item)}${item.summary}`, selected: marked };
  });
}

export function helpLines(): string[] {
  return [
    "Commands",
    ...COMMANDS.map((c) => `  ${nameColumn(c)}${c.summary}`),
    "Keys",
    "  Enter        send",
    "  Tab          complete a command",
    "  Up / Down    earlier questions, or choose in a list",
    "  Ctrl+A/E     start / end of the line",
    "  Ctrl+U/W     delete to the start of the line / the word before",
    "  Esc          stop the answer; in an approval box, reject",
    "  Ctrl+C       stop; twice to exit",
  ];
}

type Poll = Pick<IpcPollState<unknown>, "data" | "error" | "stale">;

/** A list has three cases that must not look alike: no answer yet, unavailable, and empty. */
function listLines<T>(
  what: string,
  poll: Poll,
  parse: (data: unknown) => T[] | null,
  lines: (rows: T[]) => string[],
): string[] {
  if (poll.data === undefined) {
    return [
      poll.error === null ? `Checking the ${what} list…` : `The ${what} list is unavailable.`,
    ];
  }
  const rows = parse(poll.data);
  if (rows === null) {
    return [`The ${what} list is unavailable.`];
  }
  const title = `${what.charAt(0).toUpperCase()}${what.slice(1)}s${poll.stale ? " (stale)" : ""}`;
  return [title, ...lines(rows)];
}

const PROBLEMS_FIRST: readonly ConnectorRow["status"][] = [
  "error",
  "backoff",
  "paused",
  "syncing",
  "ok",
];

const GLYPHS: Readonly<Record<ConnectorRow["status"], string>> = {
  error: "⚠ ○",
  backoff: "⚠ ○",
  paused: "  ◐",
  syncing: "  ◐",
  ok: "  ●",
};

/** The health state, when it says more than the status does. */
function healthNote(row: ConnectorRow): string {
  const health = row.healthState;
  if (health === undefined || health === "healthy" || health === row.status) {
    return "";
  }
  return ` · ${stripTerminalText(health).replaceAll("_", " ")}`;
}

function connectorList(rows: ConnectorRow[]): string[] {
  const configured = rows.filter((r) => r.healthState !== "not_configured");
  const sorted = configured.toSorted(
    (a, b) =>
      PROBLEMS_FIRST.indexOf(a.status) - PROBLEMS_FIRST.indexOf(b.status) ||
      a.serviceId.localeCompare(b.serviceId),
  );
  const lines = sorted.map(
    (r) => `${GLYPHS[r.status]} ${stripTerminalText(r.serviceId)}  ${r.status}${healthNote(r)}`,
  );
  const unset = rows.length - configured.length;
  if (lines.length === 0) {
    lines.push("  None configured.");
  }
  if (unset > 0) {
    lines.push(`  ${String(unset)} more not configured`);
  }
  return lines;
}

export function connectorLines(poll: Poll): string[] {
  return listLines("connector", poll, parseConnectors, connectorList);
}

function ago(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) {
    return "just now";
  }
  if (minutes < 60) {
    return `${String(minutes)} min ago`;
  }
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${String(hours)} h ago` : `${String(Math.floor(hours / 24))} d ago`;
}

function watcherLine(row: WatcherRow, now: number): string {
  const fired =
    row.lastFiredAt === null ? "never fired" : `last fired ${ago(now - row.lastFiredAt)}`;
  const off = row.enabled === 1 ? "" : " (off)";
  return `  ${stripTerminalText(row.name)}${off}  ${fired}`;
}

export function watcherLines(poll: Poll, now: number): string[] {
  return listLines("watcher", poll, parseWatchers, (rows) =>
    rows.length === 0 ? ["  None configured."] : rows.map((r) => watcherLine(r, now)),
  );
}

import { describe, expect, test } from "bun:test";

import {
  COMMANDS,
  commandWord,
  connectorLines,
  menuItems,
  menuRows,
  watcherLines,
} from "./commands-menu.ts";
import { MIN_HEIGHT_THRESHOLD } from "./constants.ts";
import { INPUT_CHROME_ROWS, liveTextRows, menuMaxRows } from "./layout.ts";

const names = (text: string): string[] => menuItems(text).map((c) => c.name);
const answered = (data: unknown) => ({ data, error: null, stale: false });

describe("which line is a command", () => {
  test("only a slash and small letters, after trimming", () => {
    expect(commandWord("  /help ")).toBe("help");
    expect(commandWord("/nope")).toBe("nope");
    for (const line of ["/etc/hosts", "/help me", "/Help", "/", "help", "/help\nme"]) {
      expect(commandWord(line)).toBeNull();
    }
  });

  test("the menu is filtered by what is typed", () => {
    expect(names("/")).toHaveLength(6);
    expect(names("/c")).toEqual(["connectors", "clear"]);
    expect(names("/x")).toEqual([]);
    expect(names("/etc/")).toEqual([]);
    expect(names("what /")).toEqual([]);
  });

  test("a short menu keeps the chosen row in view", () => {
    const rows = menuRows(menuItems("/"), 5, 4);
    expect(rows).toHaveLength(4);
    expect(rows.at(-1)).toEqual({ text: "❯ /exit        leave nimbus tui", selected: true });
    expect(rows[0]?.text).toContain("/watchers");
  });
});

describe("/connectors", () => {
  const row = (serviceId: string, status: string, healthState?: string) => ({
    serviceId,
    status,
    healthState,
  });

  test("problems first, the health state when it says more, and a count of the rest", () => {
    const lines = connectorLines(
      answered([
        row("github", "ok", "healthy"),
        row("slack", "paused", "paused"),
        row("jira", "error", "unauthenticated"),
        row("bad\nname\u001b[2J", "backoff", "rate_limited"),
        row("notion", "ok", "not_configured"),
      ]),
    );
    expect(lines).toEqual([
      "Connectors",
      "⚠ ○ jira  error · unauthenticated",
      "⚠ ○ badname[2J  backoff · rate limited",
      "  ◐ slack  paused",
      "  ● github  ok",
      "  1 more not configured",
    ]);
  });

  test("no answer, unavailable and empty do not look alike", () => {
    expect(connectorLines({ data: undefined, error: null, stale: false })).toEqual([
      "Checking the connector list…",
    ]);
    const failed = { data: undefined, error: new Error("x"), stale: false };
    expect(connectorLines(failed)).toEqual(["The connector list is unavailable."]);
    expect(connectorLines(answered(null))).toEqual(["The connector list is unavailable."]);
    expect(connectorLines(answered([]))).toEqual(["Connectors", "  None configured."]);
  });
});

describe("/watchers", () => {
  const watcher = (name: string, enabled: number, fired: number | null) => ({
    id: name,
    name,
    enabled,
    last_fired_at: fired,
  });

  test("each watcher with its last fire, on one row", () => {
    const now = 1_000_000_000;
    const lines = watcherLines(
      {
        data: {
          watchers: [
            watcher("ci\nred\u001b]0;t", 1, now - 3 * 60_000),
            watcher("old", 0, now - 72 * 3_600_000),
            watcher("new", 1, null),
          ],
        },
        error: new Error("later poll failed"),
        stale: true,
      },
      now,
    );
    expect(lines).toEqual([
      "Watchers (stale)",
      "  cired]0;t  last fired 3 min ago",
      "  old (off)  last fired 3 d ago",
      "  new  never fired",
    ]);
  });

  test("an empty list says so", () => {
    expect(watcherLines(answered({ watchers: [] }), 0)).toEqual(["Watchers", "  None configured."]);
  });
});

test("the shortest supported terminal shows every command, with room for the rest", () => {
  const shown = menuRows(menuItems("/"), 0, menuMaxRows(MIN_HEIGHT_THRESHOLD));
  expect(shown).toHaveLength(COMMANDS.length);
  const box = INPUT_CHROME_ROWS + 1 + shown.length;
  const parts = { margin: true, banner: true, working: true, box };
  expect(liveTextRows(MIN_HEIGHT_THRESHOLD, parts)).toBeGreaterThan(0);
});

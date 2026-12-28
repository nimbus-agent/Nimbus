import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readRegisteredCommands } from "../audit/readme-cli-commands.ts";
import { pageSections } from "./doc-sections.ts";
import { REPO_ROOT } from "./lib.ts";

/**
 * The CLI reference is one page per group of commands (`docs/cli/<page>.md`) and an index (`docs/cli-reference.md`) with a
 * table of the pages and a table of every command. These tests keep the two together: a command that no page describes, or
 * that the index does not lead to, is a command nobody finds.
 */
const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), "utf8").replaceAll("\r\n", "\n");
const index = read("docs/cli-reference.md");
const files = readdirSync(join(REPO_ROOT, "docs/cli")).filter((f) => f.endsWith(".md"));
/** Guides about a task. They describe no command of their own. */
const GUIDES = new Set(["pre-commit.md", "use-in-ci.md"]);

type CommandSection = { file: string; slug: string; heading: string };
const commandSections: CommandSection[] = files
  .filter((file) => !GUIDES.has(file))
  .flatMap((file) =>
    [...pageSections(read(`docs/cli/${file}`))]
      .filter(([, heading]) => heading.includes("`nimbus "))
      .map(([slug, heading]) => ({ file, slug, heading })),
  );

/** The rows of the table under a heading of the index, each as its cells. */
function tableUnder(heading: string): string[][] {
  const from = index.indexOf(`${heading}\n`);
  expect(from).toBeGreaterThan(0);
  const lines = index.slice(from).split("\n");
  const start = lines.findIndex((l) => l.startsWith("|"));
  const length = lines.slice(start).findIndex((l) => !l.startsWith("|"));
  return lines.slice(start + 2, start + length).map((l) =>
    l
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim()),
  );
}

describe("the pages of the CLI reference", () => {
  test("every registered command has a heading on a page", async () => {
    const registered = await readRegisteredCommands();
    expect(registered.length).toBeGreaterThan(50);
    const described = (name: string) =>
      commandSections.some((s) => new RegExp(`\`nimbus ${name}(?![a-z0-9-])`).test(s.heading));
    // `help` prints the list of commands; the introduction of the index describes it.
    expect(registered.filter((name) => name !== "help" && !described(name))).toEqual([]);
  });

  test("the index leads to every heading that names a command", () => {
    const missing = commandSections
      .filter((s) => !index.includes(`](./cli/${s.file}#${s.slug})`))
      .map((s) => `add to "Every command by name": [${s.heading}](./cli/${s.file}#${s.slug})`);
    expect(missing).toEqual([]);
  });

  test("the index names every page", () => {
    expect(files.filter((f) => !index.includes(`](./cli/${f})`))).toEqual([]);
  });

  test("no page is longer than a source file may be", () => {
    const tooLong = files
      .map((f) => ({ page: `docs/cli/${f}`, lines: read(`docs/cli/${f}`).split("\n").length - 1 }))
      .filter((p) => p.lines >= 500);
    expect(tooLong).toEqual([]);
  });
});

describe("the tables of the index", () => {
  test("a row has two cells, so no command is cut off by a `|` in its text", () => {
    const rows = [...tableUnder("## Commands"), ...tableUnder("### Every command by name")];
    expect(rows.length).toBeGreaterThan(100);
    expect(rows.filter((cells) => cells.length !== 2)).toEqual([]);
  });

  test("the commands stand in alphabetical order", () => {
    const names = tableUnder("### Every command by name").map(([name = ""]) => name);
    expect(names).toEqual(names.toSorted());
  });
});

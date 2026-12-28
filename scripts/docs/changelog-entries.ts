#!/usr/bin/env bun
/**
 * One changelog file per PR. Every PR used to insert its entry at the same line of
 * `docs/CHANGELOG.md`, so each merge put every other open PR in conflict. A PR now adds
 * `docs/changelog.d/<date>-<topic>.md`, and `collect-changelog.yml` moves the entries into
 * `docs/CHANGELOG.md` after each release.
 *
 *   --check    (default) every entry file is well formed, so that --collect cannot fail on it
 *   --collect  move the entries into docs/CHANGELOG.md; prints each file it removed
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ENTRIES_DIR = "docs/changelog.d";
export const CHANGELOG = "docs/CHANGELOG.md";
const HEADING = "## Post-Phase-6 deliveries";
const README = "README.md";
const NAME = /^(\d{4}-\d{2}-\d{2})-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;

/** What is wrong with one entry file, in words; empty when nothing is. */
export function entryProblems(name: string, raw: string): string[] {
  const date = NAME.exec(name)?.[1];
  if (date === undefined) return ["is not named <YYYY-MM-DD>-<topic>.md (topic: a-z, 0-9, -)"];
  const problems: string[] = [];
  const text = raw.replaceAll("\r\n", "\n");
  const lines = text.replace(/\n$/, "").split("\n");
  if (!lines[0]?.startsWith(`- **${date}: `)) problems.push(`does not start with "- **${date}: "`);
  if (!text.endsWith("\n")) problems.push("does not end with a newline");
  if (lines.slice(1).some((l) => !/^ {2}\S/.test(l))) {
    problems.push("has a line after the first that is not indented by exactly two spaces");
  }
  // An entry moves up a folder when it is collected, which would break any other link.
  if (/\]\((?!https?:\/\/)/.test(text.replaceAll(/`[^`]*`/g, ""))) {
    problems.push("has a relative link; put the path in backticks instead");
  }
  return problems;
}

/** The entry files and everything wrong with the folder. */
export function readEntries(root: string): { names: string[]; problems: string[] } {
  const dir = join(root, ENTRIES_DIR);
  if (!existsSync(dir)) return { names: [], problems: [] };
  const names: string[] = [];
  const problems: string[] = [];
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.name === README) continue;
    const found = item.isFile()
      ? entryProblems(item.name, readFileSync(join(dir, item.name), "utf8"))
      : ["is not a file"];
    if (found.length === 0) names.push(item.name);
    problems.push(...found.map((p) => `${ENTRIES_DIR}/${item.name} ${p}`));
  }
  // Newest date first; within a day, topics in alphabetical order.
  const day = (n: string): string => n.slice(0, 10);
  names.sort((a, b) => day(b).localeCompare(day(a)) || a.localeCompare(b));
  return { names, problems };
}

/** Moves every entry to the top of the changelog. Throws, with nothing written, on any problem. */
export function collectEntries(root: string): string[] {
  const { names, problems } = readEntries(root);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  if (names.length === 0) return [];
  const path = join(root, CHANGELOG);
  const parts = readFileSync(path, "utf8").replaceAll("\r\n", "\n").split(`\n${HEADING}\n\n`);
  const [before, after] = parts;
  if (parts.length !== 2 || before === undefined || after === undefined) {
    throw new Error(`${CHANGELOG} must have exactly one "${HEADING}", followed by an empty line`);
  }
  const files = names.map((n) => join(root, ENTRIES_DIR, n));
  const text = files.map((f) => readFileSync(f, "utf8").replaceAll("\r\n", "\n")).join("");
  writeFileSync(path, `${before}\n${HEADING}\n\n${text}${after}`);
  for (const f of files) rmSync(f);
  return names.map((n) => `${ENTRIES_DIR}/${n}`);
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..", "..");
  const [mode = "--check"] = process.argv.slice(2);
  if (mode === "--collect") {
    for (const removed of collectEntries(root)) console.log(removed);
  } else if (mode === "--check") {
    const { names, problems } = readEntries(root);
    for (const p of problems) console.error(`::error::${p}. See ${ENTRIES_DIR}/${README}.`);
    if (problems.length > 0) process.exit(1);
    console.log(`changelog entries: ${String(names.length)} waiting, all well formed`);
  } else throw new Error(`unknown option ${mode}`);
}

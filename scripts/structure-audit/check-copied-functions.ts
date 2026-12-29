#!/usr/bin/env bun
/**
 * Copied functions (owner ruling 2026-12-29): a new copy of a function is refused, and the copies that
 * were there when the check landed stand on a list that only gets shorter.
 *
 * Copies are functions in different files of one package with the same shape (`copied-functions/shapes.ts`:
 * the syntax tree without types and with numbered local names). `docs/structure-audit/copied-functions-baseline.json`
 * holds two lists of `<file>#<function>`: `groups`, to be cleaned up, and `allowed`, copies that must stay,
 * each with its reason. A member that is no longer a copy fails too: `--update` takes it away, so that it
 * cannot come back unseen.
 *
 * Not seen: functions under 15 words, methods and functions handed straight to a call, and every
 * function that uses something of its own file, a function around it, `this` or `import.meta` (about half).
 * Two functions that differ only in a helper each of them copied are found once that helper is shared.
 * Two packages are never compared, since the CLI may not import the gateway. Two pull requests that are
 * green alone can bring a copy to main together.
 *
 * Usage: `bun run audit:copied-functions` · `--update` after a clean-up · `--init` once, for a new list.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { type FoundFunction, functionsIn } from "./copied-functions/shapes.ts";
import { auditOutputPath } from "./lib.ts";
import { repoFiles } from "./repo-files.ts";

const LIST_NAME = "copied-functions-baseline.json";
const LIST_PATH = auditOutputPath(LIST_NAME);

/** A deliberate copy of `gateway-process.ts`, held equal by a test: its header says why. */
const TWIN = "packages/cli/src/lib/gw-state-helpers.ts";

const PRODUCT_CODE = /^packages\/[^/]+\/src\/.+\.tsx?$/;
const TEST_CODE = /\.d\.ts$|\.test\.|\.test-helpers?\.|\/(?:test|testing|fixtures|__fixtures__)\//;

export interface CopyList {
  /** To be cleaned up. */
  readonly groups: ReadonlyArray<readonly string[]>;
  /** To stay. */
  readonly allowed: ReadonlyArray<{ readonly members: readonly string[]; readonly why: string }>;
}

export interface Verdict {
  /** Groups that no entry holds completely. */
  readonly fresh: FoundFunction[][];
  /** Per entry, the members that are no copy any more. */
  readonly stale: string[][];
}

export const isRead = (path: string): boolean =>
  PRODUCT_CODE.test(path) && !TEST_CODE.test(path) && path !== TWIN;

const memberOf = (f: FoundFunction): string => `${f.file}#${f.name}`;
const byText = (a: string, b: string): number => (a < b ? -1 : Number(a > b));
const packageOf = (file: string): string => file.split("/", 2).join("/");

/** The groups of equal functions in different files of one package. */
export function copiesIn(found: readonly FoundFunction[]): FoundFunction[][] {
  const byShape = Map.groupBy(found, (f) => `${packageOf(f.file)} ${f.shape}`);
  return [...byShape.values()]
    .filter((group) => new Set(group.map((f) => f.file)).size > 1)
    .map((group) => group.toSorted((a, b) => byText(memberOf(a), memberOf(b))));
}

const holds = (entry: readonly string[], group: readonly FoundFunction[]): boolean =>
  group.every((f) => entry.includes(memberOf(f)));

/** The members of an entry that still are copies of one another, whatever new copy joined them. */
function stillCopied(entry: readonly string[], copies: readonly FoundFunction[][]): string[] {
  const now = new Set(
    copies
      .map((group) => group.filter((f) => entry.includes(memberOf(f))))
      .filter((ours) => new Set(ours.map((f) => f.file)).size > 1)
      .flatMap((ours) => ours.map(memberOf)),
  );
  return entry.filter((m) => now.has(m));
}

export function judge(copies: readonly FoundFunction[][], list: CopyList): Verdict {
  const entries = [...list.groups, ...list.allowed.map((a) => a.members)];
  return {
    fresh: copies.filter((group) => !entries.some((entry) => holds(entry, group))),
    stale: entries
      .map((entry) => {
        const now = stillCopied(entry, copies);
        return entry.filter((m) => !now.includes(m));
      })
      .filter((gone) => gone.length > 0),
  };
}

/** The list without what is gone. Never longer: a new copy needs a hand edit that a reviewer sees. */
export function shortened(copies: readonly FoundFunction[][], list: CopyList): CopyList {
  return {
    groups: list.groups.map((g) => stillCopied(g, copies)).filter((g) => g.length > 0),
    allowed: list.allowed
      .map((a) => ({ ...a, members: stillCopied(a.members, copies) }))
      .filter((a) => a.members.length > 0),
  };
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function membersOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 2) {
    throw new Error(`${LIST_NAME}: an entry needs two or more members`);
  }
  return value.map((m: unknown) => {
    if (typeof m === "string" && /^packages\/[^#]+#[^#]+$/.test(m)) return m;
    throw new Error(`${LIST_NAME}: ${JSON.stringify(m)} is not <file>#<function>`);
  });
}

export function parseList(value: unknown): CopyList {
  if (!isObject(value) || !Array.isArray(value["groups"]) || !Array.isArray(value["allowed"])) {
    throw new Error(`${LIST_NAME}: expected "groups" and "allowed"`);
  }
  return {
    groups: value["groups"].map(membersOf),
    allowed: value["allowed"].map((entry: unknown) => {
      const why = isObject(entry) ? entry["why"] : undefined;
      if (!isObject(entry) || typeof why !== "string" || why.trim() === "") {
        throw new Error(`${LIST_NAME}: an allowed entry needs a reason ("why")`);
      }
      return { members: membersOf(entry["members"]), why };
    }),
  };
}

export const currentCopies = (): FoundFunction[][] =>
  copiesIn(repoFiles(["packages"], isRead).flatMap((f) => functionsIn(f.path, f.contents)));

function writeList(list: CopyList): void {
  const body = {
    $comment:
      "Functions that stand word for word in several files. `groups` only gets shorter: share the function, then run `bun run audit:copied-functions --update`. `allowed` holds copies that must stay, each with its reason. See scripts/structure-audit/check-copied-functions.ts.",
    ...list,
  };
  writeFileSync(LIST_PATH, `${JSON.stringify(body, null, 2)}\n`);
}

function init(copies: readonly FoundFunction[][]): number {
  if (existsSync(LIST_PATH)) {
    console.error(
      `copied-functions: --init refuses to replace ${LIST_PATH}: it would accept copies.`,
    );
    return 2;
  }
  const groups = copies
    .map((g) => g.map(memberOf))
    .sort((a, b) => byText(a.join(" "), b.join(" ")));
  writeList({ groups, allowed: [] });
  console.log(`copied-functions: wrote ${groups.length} groups to ${LIST_PATH}`);
  return 0;
}

/** One line per copy that is not listed; all of them when two listed entries became one function. */
function freshLines(group: readonly FoundFunction[], listed: ReadonlySet<string>): string[] {
  const [first, ...others] = group.toSorted((a, b) => Number(b.exported) - Number(a.exported));
  if (first === undefined) return [];
  const isNew = (f: FoundFunction): boolean => !listed.has(memberOf(f));
  const named = group.some(isNew) ? isNew : () => true;
  const how = first.exported
    ? "Import it (or move it to a shared file)"
    : "Move it to a shared file and import it";
  const lines = others
    .filter(named)
    .map(
      (f) =>
        `::error file=${f.file},line=${f.line}::${f.name} is the same function as ${first.name} in ${first.file}:${first.line}. ${how}.`,
    );
  if (named(first)) {
    const places = others.map((f) => `${f.file}:${f.line}`).join(", ");
    lines.push(
      `::error file=${first.file},line=${first.line}::${first.name} is written again in ${places}.`,
    );
  }
  return lines;
}

export function messages({ fresh, stale }: Verdict, list: CopyList): string[] {
  const listed = new Set([...list.groups, ...list.allowed.map((a) => a.members)].flat());
  const lines = fresh.flatMap((group) => freshLines(group, listed));
  if (stale.length > 0) {
    lines.push(
      `::error::copied-functions: no copies any more (good news): ${stale.flat().join(", ")}. Run \`bun run audit:copied-functions --update\` and commit docs/structure-audit/${LIST_NAME}. After a rename, edit the path or name in that file by hand.`,
    );
  }
  return lines;
}

function main(argv: readonly string[]): number {
  const copies = currentCopies();
  if (argv.includes("--init")) return init(copies);
  const before = parseList(JSON.parse(readFileSync(LIST_PATH, "utf8")));
  const list = argv.includes("--update") ? shortened(copies, before) : before;
  if (argv.includes("--update")) writeList(list);
  const lines = messages(judge(copies, list), list);
  for (const line of lines) console.error(line);
  if (lines.length > 0) return 1;
  const many = list.groups.reduce((n, g) => n + g.length - 1, 0);
  console.log(
    `copied-functions: OK (${list.groups.length} groups with ${many} copies to clean up, ${list.allowed.length} allowed)`,
  );
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));

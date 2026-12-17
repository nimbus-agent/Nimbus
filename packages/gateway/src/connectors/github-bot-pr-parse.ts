/**
 * Parse what a Dependabot or Renovate PR bumps (Phase 12 slice 6, U6/U7). Pure: no I/O, no network.
 * The body is read up to its first 64 KiB; every stored string is trimmed, capped and screened
 * (`github-bot-pr-shared.ts`). A PR that does not parse yields no bumps.
 */
import { isRenovateMaintenanceTitle, parseRenovate } from "./github-bot-pr-renovate.ts";
import {
  type BotName,
  type DependencyBump,
  ecosystemFromLabels,
  finalizeBumps,
  firstToken,
  MAX_BODY_CHARS,
  MAX_RAW_BUMPS,
  MAX_TITLE_CHARS,
  normalizeEcosystem,
  type RawBump,
  readLink,
  stripTicks,
} from "./github-bot-pr-shared.ts";

export type { BotName, DependencyBump } from "./github-bot-pr-shared.ts";

export type BotPrKind = "dependency" | "maintenance";

export interface ParsedBotPr {
  bumps: DependencyBump[];
  kind: BotPrKind;
}

export interface BotPrInput {
  bot: BotName;
  title: string;
  body: string | null | undefined;
  headRef?: string | null | undefined;
  labels: readonly string[];
}

const TITLE_BUMP = /\bbump\s/i;
const TITLE_REQUIREMENT = /\bupdate\s+(\S+)\s+requirement\s+from\s/i;
const REQUIREMENTS_LINE = "Updates the requirements on ";

interface Head {
  name: string;
  url: string | null;
  rest: string;
}

/** `[pkg](url) …`, `` `pkg` … `` or a bare `pkg from …`. */
function readPackageHead(s: string): Head | null {
  const link = readLink(s);
  if (link !== null) return { name: stripTicks(link.text), url: link.url, rest: link.rest };
  if (s.startsWith("`")) {
    const end = s.indexOf("`", 1);
    if (end < 0) return null;
    return { name: s.slice(1, end).trim(), url: null, rest: s.slice(end + 1) };
  }
  const at = s.indexOf(" from ");
  if (at < 0) return null;
  return { name: stripTicks(s.slice(0, at)), url: null, rest: s.slice(at) };
}

/**
 * A version. In backticks it is the whole backtick content (`>= 2, < 3`, `~> 3.1`); unbackticked it
 * ends at whitespace, `<`, a backtick, `)`, `]` or end of line, so no HTML or Markdown lands in it.
 */
function versionToken(s: string): string {
  let t = s.trim();
  if (t.startsWith("`")) {
    const end = t.indexOf("`", 1);
    if (end > 0) return t.slice(1, end).trim();
    t = t.slice(1); // an unclosed backtick: read it as an unbackticked version
  }
  let i = 0;
  while (i < t.length && !"`<)] \t\r\n\f\v".includes(t.charAt(i))) i++;
  return t.slice(0, i);
}

/** ` from A to B` (versions with or without backticks; a trailing full stop dropped). */
function readFromTo(rest: string): { from: string; to: string } | null {
  const i = rest.indexOf(" from ");
  if (i < 0) return null;
  const after = rest.slice(i + 6);
  const j = after.indexOf(" to ");
  if (j < 0) return null;
  const from = versionToken(after.slice(0, j));
  let to = versionToken(after.slice(j + 4));
  if (to.endsWith(".")) to = to.slice(0, -1);
  if (from === "" || to === "") return null;
  return { from, to };
}

function dependabotEcosystem(headRef: string | null | undefined, labels: readonly string[]) {
  if (headRef?.startsWith("dependabot/") === true) {
    const fromRef = normalizeEcosystem(headRef.split("/")[1]);
    if (fromRef !== null) return fromRef;
  }
  return ecosystemFromLabels(labels);
}

/** The title's `in /dir` (a directory, as Dependabot gives it). */
function titleDirectory(title: string): string | null {
  const at = title.indexOf(" in /");
  if (at < 0) return null;
  return firstToken(title.slice(at + 4)) || null;
}

/** Name to link, from "Bumps the <g> group with N updates: [a](url), [b](url)". */
function groupSummaryLinks(line: string, start?: number): Map<string, string> {
  const out = new Map<string, string>();
  const colon = line.indexOf(": ");
  let pos = start ?? (colon < 0 ? line.length : colon + 2);
  while (pos < line.length && out.size < MAX_RAW_BUMPS) {
    const open = line.indexOf("[", pos);
    if (open < 0) break;
    // A missing "](" or ")" means no later "[" can match either: stop, never rescan.
    const mid = line.indexOf("](", open + 1);
    if (mid < 0) break;
    const end = line.indexOf(")", mid);
    if (end < 0) break;
    const name = stripTicks(line.slice(open + 1, mid));
    if (!out.has(name)) out.set(name, line.slice(mid + 2, end));
    pos = end + 1;
  }
  return out;
}

/** What a Dependabot bump inherits from the PR: the ecosystem and the title's directory. */
interface DependabotPr {
  readonly ecosystem: string | null;
  readonly dir: string | null;
}

/** The body read so far: a single PR's bump, a group's links and bumps, the requirements link. */
interface DependabotBody {
  single: RawBump | null;
  links: Map<string, string>;
  inGroup: boolean;
  requirementLink: { name: string; url: string } | null;
  readonly grouped: RawBump[];
}

function parseDependabot(
  title: string,
  body: string,
  ecosystem: string | null,
  dir: string | null,
): RawBump[] {
  const pr: DependabotPr = { ecosystem, dir };
  const read = readDependabotBody(body, pr);
  if (read.grouped.length > 0) return read.grouped;
  if (read.single !== null) return [read.single];
  return dependabotTitleBump(title, read.requirementLink, pr);
}

function readDependabotBody(body: string, pr: DependabotPr): DependabotBody {
  const read: DependabotBody = {
    single: null,
    links: new Map(),
    inGroup: false,
    requirementLink: null,
    grouped: [],
  };
  for (const raw of body.split("\n")) {
    if (read.grouped.length >= MAX_RAW_BUMPS) break;
    readDependabotLine(raw.trim(), read, pr);
  }
  return read;
}

function readDependabotLine(line: string, read: DependabotBody, pr: DependabotPr): void {
  if (line.startsWith("Bumps the ")) {
    // As in `readBumpsLine`: once a single bump is read, a later "Bumps the" is release-note text.
    if (read.single !== null) return;
    read.links = groupSummaryLinks(line);
    read.inGroup = true;
  } else if (line.startsWith("Bumps ")) {
    readBumpsLine(line, read, pr);
  } else if (line.startsWith(REQUIREMENTS_LINE)) {
    const link = readLink(line.slice(REQUIREMENTS_LINE.length));
    if (read.requirementLink === null && link !== null) {
      read.requirementLink = { name: stripTicks(link.text), url: link.url };
    }
  } else if (read.inGroup && line.startsWith("Updates ")) {
    const head = readPackageHead(line.slice(8));
    const ft = head === null ? null : readFromTo(head.rest);
    if (head !== null && ft !== null) {
      const sourceUrl = read.links.get(head.name) ?? null;
      read.grouped.push({
        package: head.name,
        ...ft,
        manifestPath: pr.dir,
        ecosystem: pr.ecosystem,
        sourceUrl,
      });
    }
  }
}

/** "Bumps <pkg> from <a> to <b>." is a single PR's bump; "Bumps a and b." opens the Updates reading. */
function readBumpsLine(line: string, read: DependabotBody, pr: DependabotPr): void {
  if (read.single !== null) return;
  const head = readPackageHead(line.slice(6));
  const ft = head === null ? null : readFromTo(head.rest);
  if (head !== null && ft !== null) {
    read.single = {
      package: head.name,
      ...ft,
      manifestPath: pr.dir,
      ecosystem: pr.ecosystem,
      sourceUrl: head.url,
    };
    return;
  }
  if (read.inGroup) return;
  // "Bumps a and b." / "Bumps a, b and c.": a multi-package PR opens the Updates reading too.
  const list = line.slice(6);
  if (list.includes(" and ") || list.includes(", ")) {
    read.links = groupSummaryLinks(line, 6);
    read.inGroup = true;
  }
}

/** The title's bump, when the body gave none: a requirement update, else "Bump <pkg> from <a> to <b>". */
function dependabotTitleBump(
  title: string,
  requirementLink: { name: string; url: string } | null,
  pr: DependabotPr,
): RawBump[] {
  const req = TITLE_REQUIREMENT.exec(title);
  if (req !== null) return titleRequirementBump(title, req, requirementLink, pr);
  const m = TITLE_BUMP.exec(title);
  if (m === null) return [];
  const head = readPackageHead(title.slice(m.index + m[0].length));
  const ft = head === null ? null : readFromTo(head.rest);
  if (head === null || ft === null) return [];
  return [
    { package: head.name, ...ft, manifestPath: pr.dir, ecosystem: pr.ecosystem, sourceUrl: null },
  ];
}

function titleRequirementBump(
  title: string,
  req: RegExpExecArray,
  requirementLink: { name: string; url: string } | null,
  pr: DependabotPr,
): RawBump[] {
  const name = stripTicks(req[1] ?? "");
  // Requirements are ranges ("~> 3.0"), so `to` runs to " in /dir" or the end, not one token.
  const tail = title.slice(req.index + req[0].length);
  const sep = tail.indexOf(" to ");
  if (name === "" || sep < 0) return [];
  let toText = tail.slice(sep + 4);
  const inDir = toText.indexOf(" in /");
  if (inDir >= 0) toText = toText.slice(0, inDir);
  const ft = { from: stripTicks(tail.slice(0, sep)), to: stripTicks(toText) };
  const url = requirementLink?.name === name ? requirementLink.url : null;
  return [{ package: name, ...ft, manifestPath: pr.dir, ecosystem: pr.ecosystem, sourceUrl: url }];
}

export function parseBotPr(input: BotPrInput): ParsedBotPr {
  const title = (input.title ?? "").slice(0, MAX_TITLE_CHARS);
  const body = (input.body ?? "").slice(0, MAX_BODY_CHARS);
  if (input.bot === "renovate") {
    if (isRenovateMaintenanceTitle(title)) return { bumps: [], kind: "maintenance" };
    return { bumps: finalizeBumps("renovate", parseRenovate(title, body)), kind: "dependency" };
  }
  const ecosystem = dependabotEcosystem(input.headRef, input.labels);
  const raws = parseDependabot(title, body, ecosystem, titleDirectory(title));
  return { bumps: finalizeBumps("dependabot", raws), kind: "dependency" };
}

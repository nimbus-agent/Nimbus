/** Renovate PR parsing: the update table in the body, and the title as a single-package fallback. */
import {
  firstToken,
  MAX_RAW_BUMPS,
  normalizeEcosystem,
  type RawBump,
  readLink,
  sourceRepoUrl,
  stripTicks,
} from "./github-bot-pr-shared.ts";

const TABLE_MARKER = "This PR contains the following updates";
const MAINTENANCE_TITLE = /configure renovate|lock[ -]?file maintenance/i;
const TITLE_UPDATE = /\bupdate dependency\s/i;

export function isRenovateMaintenanceTitle(title: string): boolean {
  return MAINTENANCE_TITLE.test(title);
}

/** Split a table row on unescaped pipes; an escaped pipe (backslash-pipe) stays in its cell as `|`. */
function splitRow(line: string): string[] {
  const t = line.trim();
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < t.length; i++) {
    const ch = t.charAt(i);
    if (ch === "\\" && t.charAt(i + 1) === "|") {
      cur += "|";
      i++;
    } else if (ch === "|") {
      cells.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  // A row starts and ends with a pipe: drop the empty edge cells.
  if (cells.length > 0 && cells[0]?.trim() === "") cells.shift();
  if (cells.length > 0 && cells[cells.length - 1]?.trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

function isSeparatorRow(cells: readonly string[]): boolean {
  return cells.length > 0 && cells.every((c) => c !== "" && /^:?-+:?$/.test(c));
}

/** A header cell's name: its link text when linked, lower-cased. */
function headerName(cell: string): string {
  const link = readLink(cell);
  return stripTicks(link === null ? cell : link.text).toLowerCase();
}

/** `from → to` or `from -> to`, with or without backticks, also inside a link. */
function parseChange(cell: string): { from: string; to: string } | null {
  const link = readLink(cell);
  const text = stripTicks(link === null ? cell : link.text);
  let sep = text.indexOf("→");
  let width = 1;
  if (sep < 0) {
    sep = text.indexOf("->");
    width = 2;
  }
  if (sep < 0) return null;
  const from = text.slice(0, sep).trim();
  const to = text.slice(sep + width).trim();
  if (from === "" || to === "") return null;
  return { from, to };
}

interface PackageCell {
  name: string;
  sourceUrl: string | null;
}

function parsePackageCell(cell: string): PackageCell | null {
  const link = readLink(cell);
  if (link === null) {
    const name = stripTicks(cell);
    return name === "" ? null : { name, sourceUrl: null };
  }
  const name = stripTicks(link.text);
  if (name === "") return null;
  const src = link.rest.indexOf("[source](");
  let sourceUrl: string | null = null;
  if (src >= 0) {
    const inner = readLink(link.rest.slice(src));
    if (inner !== null) sourceUrl = sourceRepoUrl(inner.url);
  }
  return { name, sourceUrl: sourceUrl ?? sourceRepoUrl(link.url) };
}

/** The Mend badge datasource in a row (`…/badges/age/<datasource>/…`), when present. */
function badgeDatasource(row: string): string | null {
  for (const marker of ["/badges/age/", "/badges/confidence/"]) {
    const at = row.indexOf(marker);
    if (at < 0) continue;
    const rest = row.slice(at + marker.length);
    const end = rest.indexOf("/");
    if (end > 0) return rest.slice(0, end);
  }
  return null;
}

function rowEcosystem(row: string, typeCell: string | undefined): string | null {
  const ds = badgeDatasource(row);
  if (ds === null) return null;
  const lower = ds.toLowerCase();
  if (lower === "github-tags" || lower === "github-releases") {
    return typeCell?.toLowerCase().includes("action") ? "github-actions" : null;
  }
  return normalizeEcosystem(lower);
}

function parseTable(body: string): RawBump[] {
  const marker = body.indexOf(TABLE_MARKER);
  if (marker < 0) return [];
  const lines = body.slice(marker).split("\n");
  let i = 0;
  while (i < lines.length && !(lines[i] ?? "").trimStart().startsWith("|")) i++;
  if (i >= lines.length) return [];
  const header = splitRow(lines[i] ?? "").map(headerName);
  const sepRow = splitRow(lines[i + 1] ?? "");
  if (!isSeparatorRow(sepRow)) return [];
  const pkgCol = header.indexOf("package");
  const changeCol = header.indexOf("change");
  const typeCol = header.indexOf("type");
  if (pkgCol < 0 || changeCol < 0) return [];
  const out: RawBump[] = [];
  for (let r = i + 2; r < lines.length && out.length < MAX_RAW_BUMPS; r++) {
    const line = lines[r] ?? "";
    if (!line.trimStart().startsWith("|")) break;
    const cells = splitRow(line);
    const pkg = parsePackageCell(cells[pkgCol] ?? "");
    const change = parseChange(cells[changeCol] ?? "");
    if (pkg === null || change === null) continue;
    out.push({
      package: pkg.name,
      from: change.from,
      to: change.to,
      manifestPath: null,
      ecosystem: rowEcosystem(line, typeCol >= 0 ? cells[typeCol] : undefined),
      sourceUrl: pkg.sourceUrl,
    });
  }
  return out;
}

const TITLE_MODULE = /\bupdate module\s/i;
const TITLE_DOCKER_IMAGE = /\bupdate docker image\s/i;
const TITLE_UPDATE_ANY = /\bupdate\s/i;
const DOCKER_TAG_TO = /\s+docker tag to\s/i;

function titleBump(pkg: string, to: string, ecosystem: string | null): RawBump[] {
  if (pkg === "" || to === "") return [];
  return [{ package: pkg, from: null, to, manifestPath: null, ecosystem, sourceUrl: null }];
}

/** "update dependency|module|docker image X to [v]B [[security]]", or "update X docker tag to B". */
function parseTitle(title: string): RawBump[] {
  const kinds: [RegExp, string | null][] = [
    [TITLE_UPDATE, null],
    [TITLE_MODULE, "gomod"],
    [TITLE_DOCKER_IMAGE, "docker"],
  ];
  for (const [re, ecosystem] of kinds) {
    const m = re.exec(title);
    if (m === null) continue;
    const rest = title.slice(m.index + m[0].length);
    const at = rest.indexOf(" to ");
    if (at < 0) return [];
    return titleBump(
      stripTicks(rest.slice(0, at)),
      stripTicks(firstToken(rest.slice(at + 4))),
      ecosystem,
    );
  }
  const u = TITLE_UPDATE_ANY.exec(title);
  if (u === null) return [];
  const rest = title.slice(u.index + u[0].length);
  const tag = DOCKER_TAG_TO.exec(rest);
  if (tag === null) return [];
  const to = firstToken(rest.slice(tag.index + tag[0].length));
  return titleBump(stripTicks(rest.slice(0, tag.index)), stripTicks(to), "docker");
}

export function parseRenovate(title: string, body: string): RawBump[] {
  const rows = parseTable(body);
  return rows.length > 0 ? rows : parseTitle(title);
}

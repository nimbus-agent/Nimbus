/** Reads the failing tests out of Bun's JUnit report, and merges a retry's report into the first. */

export interface FailingCase {
  /** Repo-relative, forward slashes. */
  readonly file: string;
  readonly line: number | undefined;
  /** `describe > … > test`, entities decoded. */
  readonly name: string;
  /** The `<failure type>`: AssertionError, TimeoutError, Error, … */
  readonly type: string;
}

// ── JUnit ──────────────────────────────────────────────────────────────────────────────────────

const ATTR = /([\w:-]+)="([^"]*)"/g;
const TOKEN =
  /<testsuite\b([^>]*?)(\/?)>|<\/testsuite>|<testcase\b([^>]*?)(\/?)>|<\/testcase>|<(?:failure|error)\b([^>]*?)\/?>/g;

function attrs(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of raw.matchAll(ATTR)) {
    const [, key, value] = m;
    if (key !== undefined && value !== undefined) out.set(key, value);
  }
  return out;
}

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, e: string) => {
    if (e.startsWith("#x")) return String.fromCodePoint(Number.parseInt(e.slice(2), 16));
    if (e.startsWith("#")) return String.fromCodePoint(Number.parseInt(e.slice(1), 10));
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[e] ?? `&${e};`;
  });
}

function normalizeFile(file: string): string {
  return decodeEntities(file).replaceAll("\\", "/").replace(/^\.\//, "");
}

type OpenCase = { file: string; line: number | undefined; name: string; type: string | undefined };

/**
 * Every failing test case in a Bun JUnit report, in document order — or `undefined` when the text
 * is not a JUnit report at all. Describe names come from the nested `<testsuite>`s; the depth-0
 * suite is the file and is not part of the name.
 */
export function failingCases(xml: string): FailingCase[] | undefined {
  if (!/<testsuites\b/.test(xml)) return undefined;
  const suites: string[] = [];
  const out: FailingCase[] = [];
  let open: OpenCase | undefined;
  for (const m of xml.matchAll(TOKEN)) {
    const tag = m[0];
    if (tag.startsWith("</testsuite")) {
      suites.pop();
    } else if (tag.startsWith("<testsuite")) {
      if (m[2] !== "/") suites.push(decodeEntities(attrs(m[1] ?? "").get("name") ?? ""));
    } else if (tag.startsWith("</testcase")) {
      if (open?.type !== undefined) {
        out.push({ file: open.file, line: open.line, name: open.name, type: open.type });
      }
      open = undefined;
    } else if (tag.startsWith("<testcase")) {
      if (m[4] === "/") continue;
      const a = attrs(m[3] ?? "");
      const line = Number(a.get("line"));
      open = {
        file: normalizeFile(a.get("file") ?? ""),
        line: a.has("line") && Number.isFinite(line) ? line : undefined,
        name: [...suites.slice(1), decodeEntities(a.get("name") ?? "")].join(" > "),
        type: undefined,
      };
    } else if (open !== undefined) {
      open.type = attrs(m[5] ?? "").get("type") ?? "Error";
    }
  }
  return out;
}

interface SuiteBlock {
  readonly file: string;
  readonly text: string;
  readonly counts: Readonly<Record<(typeof COUNTED)[number], number>>;
}

const COUNTED = ["tests", "assertions", "failures", "skipped", "time"] as const;

/** The depth-0 (per-file) `<testsuite>` elements of a report, verbatim. */
function fileSuites(xml: string): SuiteBlock[] {
  const out: SuiteBlock[] = [];
  let depth = 0;
  let start = -1;
  let head = "";
  for (const m of xml.matchAll(/<testsuite\b([^>]*?)(\/?)>|<\/testsuite>/g)) {
    const at = m.index ?? 0;
    const closing = m[0].startsWith("</");
    if (!closing && depth === 0) {
      start = at;
      head = m[1] ?? "";
    }
    const selfClosing = !closing && m[2] === "/";
    if (!closing && !selfClosing) depth += 1;
    if (closing) depth = Math.max(0, depth - 1);
    if (depth === 0 && (closing || selfClosing) && start >= 0) {
      const a = attrs(head);
      const counts = Object.fromEntries(
        COUNTED.map((k) => [k, Number(a.get(k) ?? 0) || 0]),
      ) as Record<(typeof COUNTED)[number], number>;
      out.push({
        file: normalizeFile(a.get("file") ?? a.get("name") ?? ""),
        text: xml.slice(start, at + m[0].length),
        counts,
      });
      start = -1;
    }
  }
  return out;
}

/**
 * Attempt 1's report with every file the retry ran replaced by the retry's suite for it, and the
 * root totals recomputed — the report of record after a targeted retry.
 */
export function mergeJunit(first: string, retry: string): string {
  const retried = fileSuites(retry);
  const replaced = new Set(retried.map((s) => s.file));
  const kept = [...fileSuites(first).filter((s) => !replaced.has(s.file)), ...retried];
  const total = (k: (typeof COUNTED)[number]) => kept.reduce((acc, s) => acc + s.counts[k], 0);
  const root = COUNTED.map(
    (k) => `${k}="${k === "time" ? total(k).toFixed(7) : String(total(k))}"`,
  );
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites name="bun test" ${root.join(" ")}>`,
    ...kept.map((s) => `  ${s.text}`),
    `</testsuites>`,
    "",
  ].join("\n");
}

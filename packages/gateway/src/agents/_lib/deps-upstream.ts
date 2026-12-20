/**
 * The deps-update upstream reader (Phase 12 slice 7, U4; invariant I66, static D53): for each dependency bump, at most
 * ONE GitHub issue search on the repository the bump names, for open issues that mention the target version.
 *
 * The repository and the version come from a bot PR's body, so they are untrusted even though slice 6 screened them
 * when it indexed them. Each is re-validated HERE, at read time, and every refusal is a fixed Gap reason with no call:
 * the URL must be exactly `https://github.com/<owner>/<repo>` (an optional trailing `.git`; no other host, port,
 * userinfo, path, query or fragment, compared against the rebuilt string so `new URL`'s normalisation of `:443` or
 * `/../` cannot slip one through), not one of the owner's watched or indexed repositories, the GitHub base must be
 * github.com, and the version must be one plain token. The read is one `execute()` of a `github.deps.read` action on
 * the deps-read executor (never-asked consent, no delegation; the gate writes the audit row and the I29 egress row
 * before the dispatch), whose dispatcher lets it reach only `github_issue_search`. Nothing here reaches the network
 * itself.
 *
 * The reply is shape-checked; only titles are kept (never bodies), each stripped of line structure and backticks,
 * capped, and linked once through `hardenedTitleLink` to an issue URL rebuilt here (never the reply's `html_url`).
 * Budget: each read gets `min(8 s, what is left of the invocation)`; a late reply is ignored; no retry. At most
 * {@link DEPS_UPSTREAM_MAX_CALLS} calls per invocation, one per distinct `(repository, version)` pair.
 */
import { beforeReplyJson } from "../../connectors/connector-writes/before-select.ts";
import { mcpClientToolKey } from "../../connectors/lazy-mesh/tool-map.ts";
import { DEPS_READ_ACTION_TYPE, DEPS_READ_TOOL_ID } from "../../engine/deps-read.ts";
import type { ActionResult, PlannedAction } from "../../engine/types.ts";
import { isValidRepoId } from "../../servicecatalog/repo-file-fetch.ts";
import { DEPS_UPSTREAM_MAX_CALLS } from "./deps-types.ts";
import { hardenedPlain, hardenedTitleLink, stripLineStructureChars } from "./render.ts";

// Defined beside the brief's types so the renderer's disclosures can name it without importing this module.
export { DEPS_UPSTREAM_MAX_CALLS };
export const DEPS_UPSTREAM_READ_MS = 8_000;
export const DEPS_UPSTREAM_PER_PAGE = 10;
const TITLE_MAX = 120;
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

/** Every reason an upstream search was not made or not used. Fixed text: never error or provider text. */
export const DEPS_UPSTREAM_GAPS = {
  no_source_repo: "the bump names no source repository; no upstream search was made",
  bad_source_repo:
    "the source repository is not a plain https://github.com/<owner>/<repo> address; no upstream search was made",
  own_repo:
    "the source repository is one of your own watched or indexed repositories; no upstream search was made",
  not_dotcom:
    "your GitHub connector is set to GitHub Enterprise Server or an unreadable API base; upstream searches go to github.com only, so none was made",
  bad_version:
    "the target version is not one plain version token (a range, or text with spaces, quotes or search qualifiers); no upstream search was made",
  incomplete:
    "GitHub reported the search incomplete (it timed out and may have missed issues), so its count is not used",
  offline: "--offline: no upstream search was made",
  demo: "a demo gateway makes no upstream search",
  unavailable: "the upstream reader is not available on this gateway; no upstream search was made",
  cap: `not searched (cap ${DEPS_UPSTREAM_MAX_CALLS})`,
  budget: "the time budget ran out before this search; it was not made",
  policy: "the upstream read needs approval under your org policy; it was not made",
  timeout: "the upstream search did not answer in time; a later reply is ignored",
  rate_limited: "GitHub's search rate limit was reached; not retried",
  no_connector:
    "the GitHub connector is not connected, or is too old to have issue search; it was not searched",
  failed: "the upstream search failed; not retried",
  not_understood: "upstream answer not understood",
} as const;

export type DepsUpstreamGapCode = keyof typeof DEPS_UPSTREAM_GAPS;

export interface DepsUpstreamIssue {
  readonly number: number;
  /** The hardened Markdown: the title as link text, linked to {@link href}. */
  readonly titleMarkdown: string;
  /** Rebuilt here: `https://github.com/<owner>/<repo>/issues/<number>`. */
  readonly href: string;
  readonly updatedAt: string;
}

export type DepsUpstreamOutcome =
  | {
      readonly kind: "fetched";
      /** `owner/repo` as validated. */
      readonly repo: string;
      readonly to: string;
      /** GitHub's own count; it can exceed the issues shown. */
      readonly totalCount: number;
      readonly issues: readonly DepsUpstreamIssue[];
      /** "N open issues mention <to>; showing M", hardened. */
      readonly summary: string;
    }
  | { readonly kind: "gap"; readonly code: DepsUpstreamGapCode; readonly reason: string };

export interface DepsUpstreamRequest {
  readonly sourceRepoUrl: string | null;
  readonly to: string;
}

/** Injected by the handler from the deps-read slot (U3a); tests fake them. */
export interface DepsUpstreamDeps {
  /** The slot's executor: one gated read per call. */
  readonly execute: (action: PlannedAction) => Promise<ActionResult>;
  readonly githubIsDotcom: () => Promise<boolean>;
  /** `owner/repo` ids (or `github:` URNs) of every watched or indexed repository; normalised by {@link ownRepoKey}. */
  readonly ownRepos: () => ReadonlySet<string>;
  readonly nowMs: () => number;
  /** When the invocation's budget ends (absolute, on the {@link nowMs} clock). */
  readonly deadlineMs: number;
}

export type DepsUpstreamRun =
  | { readonly mode: "offline" | "demo" | "unavailable" }
  | { readonly mode: "live"; readonly deps: DepsUpstreamDeps };

const gap = (code: DepsUpstreamGapCode): DepsUpstreamOutcome => ({
  kind: "gap",
  code,
  reason: DEPS_UPSTREAM_GAPS[code],
});

/** `owner` and `repo` of an exact `https://github.com/<owner>/<repo>[.git]`, or undefined. */
export function parseGithubSourceRepo(
  raw: string,
): { readonly owner: string; readonly repo: string } | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:" || u.hostname !== "github.com" || u.port !== "") return undefined;
  if (u.username !== "" || u.password !== "" || u.search !== "" || u.hash !== "") return undefined;
  const segs = u.pathname.split("/");
  if (segs.length !== 3 || segs[0] !== "") return undefined;
  const owner = segs[1] ?? "";
  const segment = segs[2] ?? "";
  const suffix = /\.git$/i.exec(segment)?.[0] ?? "";
  const repo = segment.slice(0, segment.length - suffix.length);
  // One `.git` is stripped; a name that still ends in one (`b.git.git`) is refused, not guessed at.
  if (/\.git$/i.test(repo)) return undefined;
  if (!isValidRepoId("github", `${owner}/${repo}`)) return undefined;
  // The parser normalises (`:443`, `/../`, case in the host); only the exact rebuilt text is accepted.
  const exact = `https://github.com/${owner}/${repo}`;
  return raw === exact || raw === `${exact}${suffix}` ? { owner, repo } : undefined;
}

/**
 * The key an owner's repository is compared by (I66): trimmed, lower-cased, one leading `github:` and one trailing
 * `.git` removed. The reader maps every entry of `ownRepos()` and every candidate through it, so the refusal never
 * depends on a caller having normalised the set.
 */
export function ownRepoKey(id: string): string {
  let k = id.trim().toLowerCase();
  if (k.startsWith("github:")) k = k.slice("github:".length);
  if (k.endsWith(".git")) k = k.slice(0, -".git".length);
  return k;
}

type Validated =
  | { readonly ok: true; readonly owner: string; readonly repo: string; readonly key: string }
  | { readonly ok: false; readonly code: DepsUpstreamGapCode };

async function validate(
  req: DepsUpstreamRequest,
  own: () => ReadonlySet<string>,
  dotcom: () => Promise<boolean>,
): Promise<Validated> {
  if (req.sourceRepoUrl === null) return { ok: false, code: "no_source_repo" };
  const parsed = parseGithubSourceRepo(req.sourceRepoUrl);
  if (parsed === undefined) return { ok: false, code: "bad_source_repo" };
  const id = ownRepoKey(`${parsed.owner}/${parsed.repo}`);
  if (own().has(id)) return { ok: false, code: "own_repo" };
  if (!(await dotcom())) return { ok: false, code: "not_dotcom" };
  if (!VERSION_RE.test(req.to)) return { ok: false, code: "bad_version" };
  return { ok: true, owner: parsed.owner, repo: parsed.repo, key: `${id}\n${req.to}` };
}

/**
 * One outcome per request, in order. Requests naming the same `(repository, version)` share one outcome (one call);
 * after {@link DEPS_UPSTREAM_MAX_CALLS} distinct searches the rest are `cap`. A non-live run makes no call at all.
 */
export async function readUpstreamIssues(
  requests: readonly DepsUpstreamRequest[],
  run: DepsUpstreamRun,
): Promise<DepsUpstreamOutcome[]> {
  if (run.mode !== "live") return requests.map(() => gap(run.mode));
  const { deps } = run;
  // Read again for every request: a repository indexed or watched while the run searches is refused too.
  const own = (): ReadonlySet<string> => new Set([...deps.ownRepos()].map(ownRepoKey));
  let dotcomAnswer: Promise<boolean> | undefined;
  const dotcom = (): Promise<boolean> => {
    dotcomAnswer ??= deps.githubIsDotcom().catch(() => false);
    return dotcomAnswer;
  };
  const byPair = new Map<string, DepsUpstreamOutcome>();
  const out: DepsUpstreamOutcome[] = [];
  for (const req of requests) {
    const v = await validate(req, own, dotcom);
    if (!v.ok) {
      out.push(gap(v.code));
      continue;
    }
    const seen = byPair.get(v.key);
    if (seen !== undefined) {
      out.push(seen);
      continue;
    }
    const outcome =
      byPair.size >= DEPS_UPSTREAM_MAX_CALLS ? gap("cap") : await searchOnce(v, req.to, deps);
    byPair.set(v.key, outcome);
    out.push(outcome);
  }
  return out;
}

async function searchOnce(
  v: { readonly owner: string; readonly repo: string },
  to: string,
  deps: DepsUpstreamDeps,
): Promise<DepsUpstreamOutcome> {
  const remaining = deps.deadlineMs - deps.nowMs();
  if (remaining <= 0) return gap("budget");
  const action: PlannedAction = {
    type: DEPS_READ_ACTION_TYPE,
    payload: {
      mcpToolId: mcpClientToolKey("github", DEPS_READ_TOOL_ID),
      input: {
        owner: v.owner,
        repo: v.repo,
        text: to,
        state: "open",
        perPage: DEPS_UPSTREAM_PER_PAGE,
      },
    },
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = Promise.resolve().then(() => deps.execute(action));
  // A late reply (or a late failure) is ignored, never left unhandled.
  pending.catch(() => undefined);
  try {
    const got = await Promise.race([
      pending.then((r) => ({ timedOut: false as const, r })),
      new Promise<{ readonly timedOut: true }>((resolve) => {
        timer = setTimeout(
          () => resolve({ timedOut: true }),
          Math.min(DEPS_UPSTREAM_READ_MS, remaining),
        );
      }),
    ]);
    if (got.timedOut) return gap("timeout");
    if (got.r.status !== "ok") return gap("policy");
    return parseReply(got.r.result, v, to);
  } catch (e) {
    return gap(failureCode(e));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** A fixed code for a thrown dispatch or tool error; the message is read, never shown. */
function failureCode(e: unknown): DepsUpstreamGapCode {
  const msg = e instanceof Error ? e.message : "";
  if (/rate limit|\b429\b|secondary rate|abuse detection/i.test(msg)) return "rate_limited";
  if (/^Tool not found$|not connected|no (?:github )?credential/i.test(msg)) return "no_connector";
  return "failed";
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

function parseReply(
  reply: unknown,
  v: { readonly owner: string; readonly repo: string },
  to: string,
): DepsUpstreamOutcome {
  let body: unknown;
  try {
    body = beforeReplyJson(reply);
  } catch (e) {
    // An `isError` reply carries the server's own message; unreadable text is not understood.
    if (e instanceof SyntaxError || e instanceof TypeError) return gap("not_understood");
    return gap(failureCode(e));
  }
  if (!isRecord(body) || !isCount(body["total_count"]) || !Array.isArray(body["items"])) {
    return gap("not_understood");
  }
  // GitHub sets `incomplete_results` when the search timed out: a short (even zero) count is then not evidence.
  if (body["incomplete_results"] === true) return gap("incomplete");
  const issues: DepsUpstreamIssue[] = [];
  for (const it of body["items"] as unknown[]) {
    if (
      !isRecord(it) ||
      !isCount(it["number"]) ||
      it["number"] === 0 ||
      typeof it["title"] !== "string" ||
      typeof it["state"] !== "string" ||
      typeof it["updated_at"] !== "string"
    ) {
      return gap("not_understood");
    }
    if (issues.length >= DEPS_UPSTREAM_PER_PAGE) continue;
    const href = `https://github.com/${v.owner}/${v.repo}/issues/${it["number"]}`;
    const plain = stripLineStructureChars(it["title"]).replaceAll("`", "");
    const capped = plain.length > TITLE_MAX ? `${plain.slice(0, TITLE_MAX)}…` : plain;
    issues.push({
      number: it["number"],
      titleMarkdown: hardenedTitleLink(capped, href),
      href,
      updatedAt: hardenedPlain(it["updated_at"], 40),
    });
  }
  const total = body["total_count"];
  const mention = total === 1 ? "open issue mentions" : "open issues mention";
  return {
    kind: "fetched",
    repo: `${v.owner}/${v.repo}`,
    to,
    totalCount: total,
    issues,
    summary: `${total} ${mention} ${hardenedPlain(to, 64)}; showing ${issues.length}`,
  };
}

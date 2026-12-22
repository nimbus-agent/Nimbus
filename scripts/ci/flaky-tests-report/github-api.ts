/** The GitHub answers the report reads, and the `gh` client that retries a failed call. */

import { isRecord, parseHttpStatus } from "../../structure-audit/_gh-audit.ts";

const RETRY_DELAY_MS = 3_000;

export interface WorkflowRun {
  readonly id: number;
  readonly event: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly checkSuiteId: number;
  readonly createdAt: string;
}

/** The objects under `key` on every page of a `--slurp`ed list response. */
function listItems(pages: unknown, key: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (!Array.isArray(pages)) return out;
  for (const page of pages as unknown[]) {
    const list = isRecord(page) ? page[key] : undefined;
    if (Array.isArray(list)) out.push(...(list as unknown[]).filter(isRecord));
  }
  return out;
}

export function parseWorkflowRuns(pages: unknown): WorkflowRun[] {
  const out: WorkflowRun[] = [];
  for (const r of listItems(pages, "workflow_runs")) {
    const { id, event, status, conclusion, check_suite_id: suite, created_at: createdAt } = r;
    if (
      typeof id !== "number" ||
      typeof event !== "string" ||
      typeof status !== "string" ||
      typeof suite !== "number" ||
      typeof createdAt !== "string"
    ) {
      continue;
    }
    const verdict = typeof conclusion === "string" ? conclusion : null;
    out.push({ id, event, status, conclusion: verdict, checkSuiteId: suite, createdAt });
  }
  return out;
}

const SCANNED_EVENTS = new Set(["pull_request", "push"]);

/** Finished, uncancelled push/pull_request runs created since `since`. */
export function selectRuns(
  runs: readonly WorkflowRun[],
  since: string,
): { kept: WorkflowRun[]; skipped: number } {
  const sinceMs = Date.parse(since);
  const kept = runs.filter(
    (r) =>
      SCANNED_EVENTS.has(r.event) &&
      r.status === "completed" &&
      r.conclusion !== "cancelled" &&
      Date.parse(r.createdAt) >= sinceMs,
  );
  return { kept, skipped: runs.length - kept.length };
}

export interface CheckRun {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string | null;
  /** The job page. */
  readonly url: string;
  readonly annotationsCount: number;
}

export function parseCheckRuns(pages: unknown): CheckRun[] {
  const out: CheckRun[] = [];
  for (const c of listItems(pages, "check_runs")) {
    const { id, name, conclusion, html_url: url, output } = c;
    if (typeof id !== "number" || typeof name !== "string" || typeof url !== "string") continue;
    const count = isRecord(output) ? output["annotations_count"] : undefined;
    out.push({
      id,
      name,
      conclusion: typeof conclusion === "string" ? conclusion : null,
      url,
      annotationsCount: typeof count === "number" ? count : 0,
    });
  }
  return out;
}

// ── GitHub access ─────────────────────────────────────────────────────────────────────────────

export interface SpawnResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type Spawn = (args: readonly string[], stdin: string | undefined) => Promise<SpawnResult>;

export interface Gh {
  /** Every page of a GET (`gh api --paginate --slurp <path>`); one request counted per page. */
  pages(path: string): Promise<unknown[]>;
  /** Any other `gh` command, its stdout; counted as one request. Never retried: it may write. */
  run(args: readonly string[], stdin?: string): Promise<string>;
  /** Requests made so far. */
  calls(): number;
}

export function createGh(spawn: Spawn, sleep: (ms: number) => Promise<void>): Gh {
  let calls = 0;
  const failed = (args: readonly string[], r: SpawnResult): Error =>
    new Error(
      `gh ${args.join(" ")} failed (exit ${String(r.code)}): ${r.stderr.trim() || r.stdout.trim() || "no output"}`,
    );
  return {
    async pages(path) {
      const args = ["api", "--paginate", "--slurp", path];
      for (let attempt = 1; ; attempt += 1) {
        const r = await spawn(args, undefined);
        if (r.code !== 0) {
          calls += 1;
          // A 5xx or a network failure (no HTTP status at all) is worth one more try; a 4xx is not.
          const status = parseHttpStatus(r.stderr);
          if (attempt === 1 && (status === undefined || status >= 500)) {
            await sleep(RETRY_DELAY_MS);
            continue;
          }
          throw failed(args, r);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(r.stdout);
        } catch {
          throw new Error(
            `gh ${args.join(" ")} returned non-JSON output: ${r.stdout.slice(0, 200)}`,
          );
        }
        if (!Array.isArray(parsed)) {
          throw new Error(`gh ${args.join(" ")} did not return an array of pages`);
        }
        const pages: unknown[] = parsed;
        calls += Math.max(1, pages.length);
        return pages;
      }
    },
    async run(args, stdin) {
      const r = await spawn(args, stdin);
      calls += 1;
      if (r.code !== 0) throw failed(args, r);
      return r.stdout;
    },
    calls: () => calls,
  };
}

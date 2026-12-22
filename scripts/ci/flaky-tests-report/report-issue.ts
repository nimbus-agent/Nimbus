/** Opens, updates or closes the one report issue. */

import { isRecord } from "../../structure-audit/_gh-audit.ts";
import type { Gh } from "./github-api.ts";

export const ISSUE_TITLE = "Flaky tests on CI";
export const ISSUE_LABEL = "flaky-tests";

const LABEL_COLOR = "FBCA04";
const LABEL_DESCRIPTION = "Tests that failed and then passed on a CI leg's retry";

// ── The issue ─────────────────────────────────────────────────────────────────────────────────

export interface OpenIssue {
  readonly number: number;
  readonly title: string;
}

export type IssueAction =
  | { readonly kind: "create" }
  | { readonly kind: "edit"; readonly number: number }
  | { readonly kind: "close"; readonly number: number }
  | { readonly kind: "none" };

export function parseOpenIssues(raw: unknown): OpenIssue[] {
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[]).flatMap((i) =>
    isRecord(i) && typeof i["number"] === "number" && typeof i["title"] === "string"
      ? [{ number: i["number"], title: i["title"] }]
      : [],
  );
}

/** Search matches loosely, so only an exact title counts; with two, the oldest is kept current. */
export function planIssueAction(open: readonly OpenIssue[], hasRows: boolean): IssueAction {
  const numbers = open.filter((i) => i.title === ISSUE_TITLE).map((i) => i.number);
  const existing = numbers.length === 0 ? undefined : Math.min(...numbers);
  if (hasRows)
    return existing === undefined ? { kind: "create" } : { kind: "edit", number: existing };
  return existing === undefined ? { kind: "none" } : { kind: "close", number: existing };
}

async function ensureLabel(gh: Gh, repo: string): Promise<void> {
  // `--force` updates the label when it exists, so this is safe to run every night.
  await gh.run([
    "label",
    "create",
    ISSUE_LABEL,
    "--repo",
    repo,
    "--color",
    LABEL_COLOR,
    "--description",
    LABEL_DESCRIPTION,
    "--force",
  ]);
}

/** Carries out `action`; the body goes over stdin, so its size never meets an argv limit. */
export async function applyIssueAction(
  gh: Gh,
  repo: string,
  action: IssueAction,
  body: string,
  closeComment: string,
): Promise<string> {
  switch (action.kind) {
    case "none":
      return "nothing flaky and no open issue: nothing to do";
    case "close":
      await gh.run([
        "issue",
        "close",
        String(action.number),
        "--repo",
        repo,
        "--comment",
        closeComment,
      ]);
      return `nothing flaky: closed #${String(action.number)}`;
    case "create": {
      await ensureLabel(gh, repo);
      const url = await gh.run(
        [
          "issue",
          "create",
          "--repo",
          repo,
          "--title",
          ISSUE_TITLE,
          "--label",
          ISSUE_LABEL,
          "--body-file",
          "-",
        ],
        body,
      );
      return `opened ${url.trim()}`;
    }
    case "edit":
      await ensureLabel(gh, repo);
      await gh.run(
        [
          "issue",
          "edit",
          String(action.number),
          "--repo",
          repo,
          "--add-label",
          ISSUE_LABEL,
          "--body-file",
          "-",
        ],
        body,
      );
      return `updated #${String(action.number)}`;
  }
}

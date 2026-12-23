import { runAgentCli } from "../lib/agent-cli-dispatcher.ts";
import { isHelpRequest } from "../lib/command-help.ts";
import { ACCESS_DRAFT_USAGE, runAccessDraftCommand } from "./access-draft.ts";

/** Local structural stand-in for the gateway's `AccessReviewBrief`; `--json` prints the object verbatim. */
export type AccessReviewBriefLike = {
  kind: "access_review";
  policies: { rows: unknown[]; total: number };
  gaps: { category: string; detail: string }[];
};

export function isAccessReviewBriefLike(v: unknown): v is AccessReviewBriefLike {
  if (v === null || typeof v !== "object") return false;
  const b = v as Record<string, unknown>;
  const policies = b["policies"] as { rows?: unknown } | null | undefined;
  return b["kind"] === "access_review" && Array.isArray(policies?.rows) && Array.isArray(b["gaps"]);
}

export const ACCESS_USAGE = [
  "Usage: nimbus access unused [<name>] [--json]",
  "  unused     AWS permissions nobody used, and Okta applications people no longer use, for `unused_days`",
  "             (turn each on under [access_review] in nimbus.toml)",
  "  <name>     one AWS policy, user, role or group (or its ARN), one Okta application or person",
  "  --json     print structured findings instead of the brief",
  "  --         everything after it is a name, for one that starts with -",
  ACCESS_DRAFT_USAGE,
].join("\n");

export type AccessArgs = { readonly target: string | undefined; readonly json: boolean };

/** Strict: another subcommand, an unknown flag or a second target is refused with the usage text. */
export function parseAccessArgs(all: readonly string[]): AccessArgs {
  const end = all.includes("--") ? all.indexOf("--") : all.length;
  const args = all.slice(0, end);
  if (args.includes("--help") || args.includes("-h")) throw new Error(ACCESS_USAGE);
  const flag = args.find((a) => a.startsWith("-") && a !== "--json");
  if (flag !== undefined) throw new Error(`Unknown flag: ${flag}\n${ACCESS_USAGE}`);
  const [sub, target, extra] = args.filter((a) => a !== "--json").concat(all.slice(end + 1));
  if (sub !== "unused" || target?.trim() === "") throw new Error(ACCESS_USAGE);
  if (extra !== undefined) throw new Error(`Unexpected argument: ${extra}\n${ACCESS_USAGE}`);
  return { target, json: args.includes("--json") };
}

export async function runAccessCli(
  args: readonly string[],
  runDraft: typeof runAccessDraftCommand = runAccessDraftCommand,
): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === "draft" && !isHelpRequest(rest)) {
    const code = await runDraft(rest);
    if (code !== 0) process.exit(code);
    return;
  }
  const { target, json } = parseAccessArgs(args);
  await runAgentCli({
    agentName: "accessReview",
    ipcMethod: "agents.accessReview",
    callParams: target === undefined ? {} : { target },
    guard: isAccessReviewBriefLike,
    json,
    // `agents.accessReview` serves only a `cli`/`ui` connection, so the brief connection declares itself first.
    declareCli: true,
  });
}

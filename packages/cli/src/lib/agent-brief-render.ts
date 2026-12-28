import { CliExit } from "./cli-exit.ts";

/** What a brief with nothing to report on says instead. */
const EMPTY_INDEX_HINT =
  "No data indexed yet — run `nimbus init` in a git repository, or `nimbus connector sync <service>`, first.\n";
/** In the demo, the index is seeded by `nimbus demo`, not by connecting a service. */
const DEMO_EMPTY_INDEX_HINT = "The demo index is empty — run nimbus demo to seed it.\n";

/**
 * A backticked `nimbus <cmd>` that does not already target the demo. `nimbus demo …` is left
 * alone: that command selects the demo root on its own, and `nimbus demo stop|reset` is exactly
 * what the tour tells the user to run.
 */
const REAL_INSTALL_COMMAND_RE = /`nimbus (?!--demo\b|demo\b)/g;

/**
 * Rewrites every backticked command a brief names — `` `nimbus connector sync github` `` in a
 * `## Gaps` remediation, say — to `` `nimbus --demo connector sync github` ``, so a user who
 * copies it out of a demo brief reaches the demo gateway, not their real install. The gateway's
 * renderers write these commands (and I31 anchors live there), so the rewrite happens here, at
 * print time, and only on the Markdown: `--json` findings are never touched. A command the demo
 * refuses (`connector sync`) stays refused — it now hits the demo gateway and gets
 * `ERR_DEMO_FORBIDDEN` instead of touching real state.
 *
 * Pure. Only BACKTICKED commands are rewritten; a bare `nimbus foo` in prose is not recognised.
 */
export function demoizeBriefCommands(markdown: string): string {
  return markdown.replace(REAL_INSTALL_COMMAND_RE, "`nimbus --demo ");
}

/**
 * The install a brief is printed for. Structurally a subset of `CliPlatformPaths`, so a caller
 * holding its paths passes them as-is; one holding only the derived flag passes `{ demo }`. The
 * flag must come from `CliPlatformPaths.demo`, never the env var directly.
 */
export interface BriefInstall {
  readonly demo?: boolean;
}

/** The brief text a CLI command prints: demo-safe commands for the demo, verbatim otherwise. */
export function briefTextFor(brief: string, install: BriefInstall): string {
  return install.demo === true ? demoizeBriefCommands(brief) : brief;
}

/**
 * Renders an agent brief to stdout/stderr. Shared across catchup and impact:
 * - `--json` → JSON-stringify findings to stdout
 * - gap category `empty_index` → stderr message + throws CliExit(1)
 * - else → print brief to stdout (demo-safe commands when `demo`, see `demoizeBriefCommands`)
 *
 * `demo` must come from the caller's `CliPlatformPaths.demo === true`, never the env var directly.
 */
export function renderAgentBrief<T extends { gaps: readonly { category: string }[] }>(
  brief: string,
  findings: T,
  json: boolean,
  demo = false,
): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(findings, null, 2)}\n`);
    return;
  }
  if (findings.gaps.some((g) => g.category === "empty_index")) {
    process.stderr.write(demo ? DEMO_EMPTY_INDEX_HINT : EMPTY_INDEX_HINT);
    throw new CliExit(1);
  }
  process.stdout.write(`${briefTextFor(brief, { demo })}\n`);
}

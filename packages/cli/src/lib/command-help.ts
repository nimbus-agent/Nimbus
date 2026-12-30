import { HELP_TEXT } from "../commands/help.ts";
import { CLI_REFERENCE_URL } from "./docs-links.ts";

/**
 * Central `--help` handling (P2-01, P2-06). `nimbus <command> … --help` (or `-h`) must print that
 * command's usage and exit 0 WITHOUT dialling the gateway and without performing the action — a
 * help flag that reached `index add <path> --help` used to register the root. The dispatcher asks
 * this module before it hands the arguments to a command handler, so no command can forget.
 *
 * The usage is the command's own block of `nimbus help` (the same text the README and CLI
 * reference are checked against), not a second copy to keep in step.
 */

/** True when an argument is `--help` / `-h`; scanning stops at a bare `--` (everything after is data). */
export function isHelpRequest(args: readonly string[]): boolean {
  for (const a of args) {
    if (a === "--") return false;
    if (a === "--help" || a === "-h") return true;
  }
  return false;
}

function escapeRegExp(s: string): string {
  return s.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/** The lines of `nimbus help` that describe `command`: each `  nimbus <command> …` line plus its indented continuation. */
export function commandHelpLines(command: string, helpText: string = HELP_TEXT): string[] {
  const start = new RegExp(String.raw`^ {2}nimbus ${escapeRegExp(command)}(?=[\s…]|$)`);
  const out: string[] = [];
  let inBlock = false;
  for (const line of helpText.split("\n")) {
    if (start.test(line)) {
      inBlock = true;
      out.push(line);
    } else if (inBlock && /^ {10,}\S/.test(line)) {
      out.push(line);
    } else {
      inBlock = false;
    }
  }
  return out;
}

/** The flags of the two commands whose `nimbus help` line has no room for them. */
const COMMAND_FLAGS: Readonly<Record<string, readonly string[]>> = {
  ask: [
    "  --session <id>    Keep the conversation: later questions with the same id see earlier ones",
    "  --agent <name>    nimbus (default), devops or research",
    "  --at <time>       Answer as the index stood then (2026-11-11T09:00, yesterday-09:00, -2h)",
    "  --computer <id>   Let the model drive a session opened with nimbus computer",
    "  --devil           Argue the other side of the question",
  ],
  search: [
    "  -s, --service <name>   Only this connector (github, slack, …)",
    "  -t, --type <type>      Only this item type (pr, issue, file, email, …)",
    "  -n, --limit <n>        Maximum results, 1 to 500 (default 20)",
    "  --keyword-only         No semantic ranking (also --no-semantic)",
    "  --semantic             Semantic ranking, the default; undoes an earlier --keyword-only",
    "  --at <time>            Answer as the index stood then (2026-11-11T09:00, yesterday-09:00, -2h)",
    "  --json                 JSON, the default",
    "  --pretty               Readable cards instead of JSON",
  ],
};

/** The text printed for `nimbus <command> --help`. */
export function commandUsageText(command: string): string {
  const lines = commandHelpLines(command);
  const body =
    lines.length > 0
      ? lines.join("\n")
      : `  nimbus ${command} [options]   (see the full reference)`;
  const flags = Object.hasOwn(COMMAND_FLAGS, command) ? COMMAND_FLAGS[command] : undefined;
  const flagText = flags === undefined ? "" : `\n\nFlags:\n${flags.join("\n")}`;
  return `Usage:\n${body}${flagText}\n\nFull reference: ${CLI_REFERENCE_URL} (nimbus help lists every command)`;
}

/**
 * Commands whose own handler already answers a LEADING `--help` with a fuller usage than the
 * `nimbus help` block, without contacting the gateway, and exits 0 (verified by running each
 * against an unreachable gateway socket). For them `<cmd> --help` is left to the handler; every
 * other position (`<cmd> sub … --help`) and every command not listed here is still intercepted,
 * so the "a help flag never acts" guarantee holds for all of them.
 */
const OWN_LEADING_HELP: ReadonlySet<string> = new Set([
  "bench",
  "catalog",
  "clip",
  "config",
  "connector",
  "db",
  "deps",
  "diag",
  "iac",
  "init",
  "llm",
  "mcp-server",
  "media",
  "people",
  "profile",
  "query",
  "security",
  "stats",
  "telemetry",
]);

/**
 * `nimbus connector auth [service] --help` belongs to its handler, which prints the setup steps of that service and
 * nothing else. Only with no other flag: `--token --help` would be read as a token, and the sign-in would run.
 */
function isSignInHelp(command: string, args: readonly string[]): boolean {
  const words = args.filter((a) => a !== "--help" && a !== "-h");
  const plain = words.length <= 2 && words.every((w) => !w.startsWith("-"));
  return command === "connector" && words[0] === "auth" && plain;
}

/** True when the dispatcher should print the usage itself instead of running `command`. */
export function shouldInterceptHelp(command: string, args: readonly string[]): boolean {
  if (!isHelpRequest(args) || isSignInHelp(command, args)) return false;
  const leading = args[0] === "--help";
  return !(leading && OWN_LEADING_HELP.has(command));
}

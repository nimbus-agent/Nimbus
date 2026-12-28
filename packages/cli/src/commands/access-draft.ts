import type { IPCClient } from "../ipc-client/index.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { BATCH_RPC_TIMEOUT_MS } from "../lib/rpc-timeouts.ts";
import { stripTerminalText } from "../lib/strip-terminal-text.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { getCliBasePaths } from "../paths.ts";

/**
 * `nimbus access draft <policy>`: a pull request that takes unused AWS permissions out of one policy. The
 * gateway asks before the branch, the commit and the pull request; a person answers each at this terminal,
 * so there is no `--yes` and no scripted consent, and without a terminal the gateway is not called.
 */
export const ACCESS_DRAFT_USAGE = [
  "Usage: nimbus access draft <policy> [--only <permission>]... [--json]",
  "  draft      a pull request that takes unused permissions out of one policy ([[access_review.terraform]])",
  "  <policy>   its name or ARN; for an inline policy with a common name <ARN of its holder>#<name>",
  "  --only     take out this permission only; can be given more than once",
  "Needs a terminal: you approve the branch, the commit and the pull request there.",
].join("\n");

export const ACCESS_DRAFT_YES_REFUSAL =
  "nimbus access draft takes no --yes and no scripted consent: a person approves each step. Nothing was sent.";
export const ACCESS_DRAFT_TTY_REFUSAL =
  "Drafting a pull request needs an interactive terminal (TTY): you answer the prompts there. Nothing was sent to the gateway.";

export interface AccessDraftArgs {
  readonly policy: string;
  readonly only: readonly string[];
  readonly json: boolean;
}

const isConsentShortcut = (a: string): boolean =>
  a === "--yes" || a === "-y" || a.startsWith("--script-consent-source");

/** The parsed command, or `{ error }` for a usage error. */
export function parseAccessDraftArgs(all: readonly string[]): AccessDraftArgs | { error: string } {
  const at = all.indexOf("--");
  const end = at === -1 || all[at - 1] === "--only" ? all.length : at;
  const args = all.slice(0, end);
  if (args.some(isConsentShortcut)) return { error: ACCESS_DRAFT_YES_REFUSAL };
  const only = args.flatMap((a, i) => (args[i - 1] === "--only" ? [a] : []));
  const rest = args.filter((_, i) => args[i - 1] !== "--only");
  const missing = only.length < rest.filter((a) => a === "--only").length;
  if (missing || only.some((a) => a.startsWith("-"))) {
    return { error: "--only needs a permission" };
  }
  const flag = rest.find((a) => a.startsWith("-") && a !== "--json" && a !== "--only");
  if (flag !== undefined) return { error: `Unknown flag: ${flag}` };
  const [policy, extra] = rest.filter((a) => !a.startsWith("--")).concat(all.slice(end + 1));
  if (policy === undefined || policy.trim() === "") return { error: "a policy is needed" };
  if (extra !== undefined) return { error: `Unexpected argument: ${extra}` };
  return { policy, only, json: args.includes("--json") };
}

interface Sink {
  out(s: string): void;
  err(s: string): void;
}

type Reply =
  | {
      readonly outcome: "opened";
      readonly policy: string;
      readonly repo: string;
      readonly branch: string;
      readonly pullRequest: string | null;
      readonly removed: readonly string[];
    }
  | {
      readonly outcome: "stopped";
      readonly reason: string;
      readonly repo: string | null;
      readonly branch: string | null;
    };

function report(r: Reply, sink: Sink): number {
  if (r.outcome === "opened") {
    const at = r.pullRequest ?? `the branch ${r.branch} of ${r.repo}`;
    const text = [
      `Opened: ${at}`,
      `Takes ${r.removed.join(", ")} out of ${r.policy}.`,
      "Nothing changes in AWS until you merge and apply it.",
    ].map(stripTerminalText);
    sink.out(`${text.join("\n")}\n`);
    return 0;
  }
  sink.err(`No pull request: ${stripTerminalText(r.reason)}\n`);
  if (r.branch !== null) {
    const left = stripTerminalText(`${r.branch} in ${r.repo ?? "the repository"}`);
    sink.err(`Look for a branch it left, and delete it if you do not want it: ${left}\n`);
  }
  return 1;
}

export async function runAccessDraftWith(
  c: Pick<IPCClient, "call">,
  { policy, only, json }: AccessDraftArgs,
  sink: Sink,
): Promise<number> {
  try {
    await declareCliClientKind(c);
    const r = await c.call<Reply>("access.draft", {
      policy,
      ...(only.length === 0 ? {} : { only }),
    });
    if (!json) return report(r, sink);
    sink.out(`${JSON.stringify(r)}\n`);
    return r.outcome === "opened" ? 0 : 1;
  } catch (error) {
    sink.err(`${stripTerminalText(error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
}

interface AccessDraftIo {
  readonly sink: Sink;
  readonly terminal: boolean;
}

function liveIo(): AccessDraftIo {
  return {
    sink: {
      out: (s) => process.stdout.write(s),
      err: (s) => process.stderr.write(s),
    },
    terminal: process.stdin.isTTY === true && process.stdout.isTTY === true,
  };
}

/** The exit code: 2 for a usage error or no terminal. */
export async function runAccessDraftCommand(
  args: readonly string[],
  io: AccessDraftIo = liveIo(),
): Promise<number> {
  const parsed = parseAccessDraftArgs(args);
  if ("error" in parsed) {
    io.sink.err(`${parsed.error}\n${ACCESS_DRAFT_USAGE}\n`);
    return 2;
  }
  if (!io.terminal) {
    io.sink.err(`${ACCESS_DRAFT_TTY_REFUSAL}\n`);
    return 2;
  }
  // The call waits on the owner's prompts, and only a person answers them.
  return withGatewayIpc((c) => runAccessDraftWith(c, parsed, io.sink), getCliBasePaths(), {
    consent: { kind: "human" },
    requestTimeoutMs: BATCH_RPC_TIMEOUT_MS,
  });
}

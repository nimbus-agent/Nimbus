// `nimbus deps audit-history <pkg> [--service <id>] [--json]` (Phase 12 slice 8, W10): a package's version history per
// repository, from the gateway's `deps.auditHistory`. The gateway renders the Markdown (the CLI cannot import gateway
// code) with every untrusted string hardened; `--json` prints the typed reply verbatim.

import type { IPCClient } from "../ipc-client/index.ts";
import { CliExit } from "../lib/cli-exit.ts";
import { declareCliClientKind } from "../lib/declare-client-kind.ts";
import { stripControlChars } from "../lib/strip-control-chars.ts";
import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { getCliPlatformPaths } from "../paths.ts";

export const DEPS_AUDIT_HISTORY_USAGE = [
  "Usage: nimbus deps audit-history <pkg> [--service <id>] [--json]",
  "  <pkg>             the package, as the manifest names it",
  "  --service <id>    only this declared service's repositories",
  "  --json            print the structured history instead of the Markdown",
  "  Per repository: each version from merged dependency-bot PRs and from the local package.json's history,",
  "  how long it was in place, and incidents on an owning service within 7 days after it arrived. Index only;",
  "  a span is time in the merged branch or the local manifest, not a deployment.",
].join("\n");

export type DepsAuditHistoryArgs = {
  readonly pkg: string;
  readonly service?: string;
  readonly json: boolean;
};

function usageError(message: string): Error {
  return new Error(`${message}\n${DEPS_AUDIT_HISTORY_USAGE}`);
}

export function parseDepsAuditHistoryArgs(args: readonly string[]): DepsAuditHistoryArgs {
  let pkg: string | undefined;
  let service: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--json") json = true;
    else if (a === "--service") {
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--") || v.trim().length === 0) {
        throw usageError("--service requires a value");
      }
      service = v.trim();
      i += 1;
    } else if (a.startsWith("-")) {
      throw usageError(`unknown flag ${a}`);
    } else if (pkg === undefined) {
      pkg = a;
    } else {
      throw usageError(`one package at most (got '${pkg}' and '${a}')`);
    }
  }
  if (pkg === undefined || pkg.trim().length === 0) throw usageError("a package is required");
  return { pkg: pkg.trim(), ...(service === undefined ? {} : { service }), json };
}

/** The `deps.auditHistory` params: never `--json`. */
export function depsAuditHistoryParams(a: DepsAuditHistoryArgs): Record<string, unknown> {
  return { pkg: a.pkg, ...(a.service === undefined ? {} : { service: a.service }) };
}

export interface DepsAuditHistoryIpc {
  call(method: string, params?: unknown): Promise<unknown>;
}

export interface DepsAuditHistorySink {
  out(s: string): void;
  err(s: string): void;
}

/** One call; prints the Markdown (or the JSON) and returns the exit code. */
export async function runDepsAuditHistoryWith(
  c: DepsAuditHistoryIpc,
  a: DepsAuditHistoryArgs,
  sink: DepsAuditHistorySink,
): Promise<number> {
  try {
    const reply = await c.call("deps.auditHistory", depsAuditHistoryParams(a));
    if (a.json) {
      sink.out(`${JSON.stringify(reply, null, 2)}\n`);
      return 0;
    }
    const markdown =
      reply !== null && typeof reply === "object"
        ? (reply as { markdown?: unknown }).markdown
        : undefined;
    if (typeof markdown !== "string") {
      sink.err("The gateway's reply carried no history (is it older than this CLI?).\n");
      return 1;
    }
    // Hardened by the gateway already; control characters are dropped again per line for an older or other gateway.
    const text = markdown.replace(/\n$/, "").split("\n").map(stripControlChars).join("\n");
    sink.out(`${text}\n`);
    return 0;
  } catch (e) {
    sink.err(`${stripControlChars(e instanceof Error ? e.message : String(e))}\n`);
    return 1;
  }
}

/** The process-level seams of the command, injectable so the exit-code paths are testable. */
export interface DepsAuditHistoryIo {
  readonly withIpc: (fn: (c: DepsAuditHistoryIpc) => Promise<number>) => Promise<number>;
  readonly sink: DepsAuditHistorySink;
}

const DEFAULT_IO: DepsAuditHistoryIo = {
  withIpc: (fn) => withGatewayIpc(fn, getCliPlatformPaths()),
  sink: { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) },
};

export async function runDepsAuditHistoryCli(
  args: readonly string[],
  io: DepsAuditHistoryIo = DEFAULT_IO,
): Promise<void> {
  const parsed = parseDepsAuditHistoryArgs(args);
  const code = await io.withIpc(async (c) => {
    // The gateway serves deps.auditHistory only to a connection that declared an owner kind.
    await declareCliClientKind(c as Pick<IPCClient, "call">);
    return runDepsAuditHistoryWith(c, parsed, io.sink);
  });
  if (code !== 0) throw new CliExit(code);
}

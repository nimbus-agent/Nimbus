// `nimbus deps update [<pkg>] [--service <id>] [--offline] [--json]` (Phase 12 slice 7, U11): what each open
// Dependabot or Renovate PR changes for you, and its risk score, from the gateway's `agents.depsUpdate`.

import { runAgentCli } from "../lib/agent-cli-dispatcher.ts";

/**
 * Local structural stand-in for the gateway's `DepsUpdateBrief` (`agents/_lib/deps-types.ts`); the CLI cannot import
 * gateway source (IPC-only rule). `--json` prints the object verbatim.
 */
export type DepsUpdateBriefLike = {
  kind: "deps_update";
  prs: unknown[];
  gaps: { category: string }[];
};

export function isDepsUpdateBriefLike(v: unknown): v is DepsUpdateBriefLike {
  if (v === null || typeof v !== "object") return false;
  const b = v as Record<string, unknown>;
  return (
    b["kind"] === "deps_update" &&
    Array.isArray(b["prs"]) &&
    Array.isArray(b["gaps"]) &&
    b["gaps"].every(
      (g) =>
        g !== null &&
        typeof g === "object" &&
        typeof (g as { category?: unknown }).category === "string",
    )
  );
}

export const DEPS_UPDATE_USAGE = [
  "Usage: nimbus deps update [<pkg>] [--service <id>] [--offline] [--json]",
  "  <pkg>             only bumps of this package (as the manifest names it)",
  "  --service <id>    only PRs on this declared service's repositories",
  "  --offline         skip the upstream issue search; nothing leaves this machine",
  "  --json            print the structured brief instead of the Markdown",
  "  Reads the open Dependabot and Renovate PRs of your watched repositories. Without --offline it makes at",
  "  most five GitHub issue searches on the packages' own repositories (titles only), each in the egress ledger.",
].join("\n");

export type DepsUpdateArgs = {
  readonly pkg?: string;
  readonly service?: string;
  readonly offline: boolean;
  readonly json: boolean;
};

function flagValue(args: readonly string[], i: number, flag: string): string {
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--") || v.trim().length === 0) {
    throw new Error(`${flag} requires a value\n${DEPS_UPDATE_USAGE}`);
  }
  return v.trim();
}

export function parseDepsUpdateArgs(args: readonly string[]): DepsUpdateArgs {
  let pkg: string | undefined;
  let service: string | undefined;
  let offline = false;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--json") json = true;
    else if (a === "--offline") offline = true;
    else if (a === "--service") {
      service = flagValue(args, i, "--service");
      i += 1;
    } else if (a.startsWith("-")) {
      throw new Error(`unknown flag ${a}\n${DEPS_UPDATE_USAGE}`);
    } else if (pkg === undefined) {
      pkg = a;
    } else {
      throw new Error(`one package at most (got '${pkg}' and '${a}')\n${DEPS_UPDATE_USAGE}`);
    }
  }
  return {
    ...(pkg === undefined ? {} : { pkg }),
    ...(service === undefined ? {} : { service }),
    offline,
    json,
  };
}

/** The `agents.depsUpdate` params: `offline` only when asked for, so an older call shape stays identical. */
export function depsUpdateParams(a: DepsUpdateArgs): Record<string, unknown> {
  return {
    ...(a.pkg === undefined ? {} : { pkg: a.pkg }),
    ...(a.service === undefined ? {} : { service: a.service }),
    ...(a.offline ? { offline: true } : {}),
  };
}

export async function runDepsUpdateCli(args: readonly string[]): Promise<void> {
  const parsed = parseDepsUpdateArgs(args);
  await runAgentCli({
    agentName: "depsUpdate",
    ipcMethod: "agents.depsUpdate",
    callParams: depsUpdateParams(parsed),
    guard: isDepsUpdateBriefLike,
    json: parsed.json,
    // `agents.depsUpdate` serves only a `cli`/`ui` connection, so the brief connection declares itself first.
    declareCli: true,
  });
}

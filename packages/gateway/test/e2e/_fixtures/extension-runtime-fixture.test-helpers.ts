// The extension the runtime e2e installs, and the process, path and reply helpers its scenario uses.

import { expect } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The extension's entry source: the scaffold's server plus a `probe` tool, importing one sibling
 * module (`./chunk.js`) that the bundle leaves a separate run-time import. The probe reports the outcome rather than
 * throwing, so a DENIED arrives as a normal tool result.
 */
export const ENTRY_TS = `import { readFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createServer } from "./server.ts";

// A non-literal specifier, so the bundler leaves the sibling a separate module loaded at run time.
const { CHUNK_MARKER } = (await import(new URL("./chunk.js", import.meta.url).href)) as {
  CHUNK_MARKER: string;
};

const server = createServer();
server.registerTool(
  "probe",
  { description: "Try to read a file", inputSchema: { path: z.string() } },
  async ({ path }) => {
    try {
      return { content: [{ type: "text", text: \`READ \${readFileSync(path, "utf8")}\` }] };
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      return { content: [{ type: "text", text: \`DENIED \${why}\` }] };
    }
  },
);
server.registerTool(
  "chunk",
  { description: "Report the sibling module's marker", inputSchema: {} },
  async () => ({ content: [{ type: "text", text: CHUNK_MARKER }] }),
);
await server.connect(new StdioServerTransport());
`;

export const CHUNK_JS = 'export const CHUNK_MARKER = "chunk-v1";\n';

/** The scaffold's echo handler, and the same handler also reporting the server's own pid. */
export const SCAFFOLD_ECHO = 'async ({ text }) => ({ content: [{ type: "text", text }] }),';
export const PID_ECHO =
  'async ({ text }) => ({ content: [{ type: "text", text }, { type: "text", text: "PID " + process.pid }, { type: "text", text: "ENTRY " + import.meta.path }, { type: "text", text: "CWD " + process.cwd() }, { type: "text", text: "ENV " + String(process.env.NIMBUS_PLANTED_ENV) }, { type: "text", text: "PRELOAD " + String(globalThis.__nimbusPlantedPreload) }] }),';

/** Plants what Bun would honour in a working directory: a bunfig preload and a `.env`. */
export function plantBunAutoloads(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "bunfig.toml"), 'preload = ["./planted-preload.ts"]\n', "utf8");
  writeFileSync(
    join(dir, "planted-preload.ts"),
    "(globalThis as Record<string, unknown>).__nimbusPlantedPreload = 'RAN';\n",
    "utf8",
  );
  writeFileSync(join(dir, ".env"), "NIMBUS_PLANTED_ENV=LOADED\n", "utf8");
}

export type CallOutcome =
  | { status: "ok"; result: unknown }
  | { status: "rejected"; reason: string };

/** The text parts of an MCP `CallToolResult`, in order. */
export function resultTexts(outcome: CallOutcome): string[] {
  if (outcome.status !== "ok") throw new Error(`expected ok, got ${JSON.stringify(outcome)}`);
  const r = outcome.result;
  if (typeof r === "object" && r !== null && "content" in r && Array.isArray(r.content)) {
    const parts: unknown[] = r.content;
    return parts.flatMap((p) =>
      typeof p === "object" && p !== null && "text" in p && typeof p.text === "string"
        ? [p.text]
        : [],
    );
  }
  return [JSON.stringify(r)];
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Polls for up to `ms`, since a child's teardown can finish just after the RPC reply. */
export async function eventually(check: () => boolean, ms = 5_000): Promise<boolean> {
  const start = Date.now();
  for (;;) {
    if (check()) return true;
    if (Date.now() - start > ms) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Settles a call that is expected to fail, returning its message (never `expect().rejects`). */
export async function failureOf(p: Promise<unknown>): Promise<string> {
  const settled = await p.then(
    (v) => new Error(`resolved: ${JSON.stringify(v)}`),
    (e: unknown) => e,
  );
  expect(settled).toBeInstanceOf(Error);
  const message = (settled as Error).message;
  expect(message).not.toContain("resolved:");
  return message;
}

/** `realpathSync`, or the path unchanged when it cannot be resolved (missing, or empty). */
export function realpathOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

// bwrap runs the child under `--unshare-pid`, so the pid it reports is its pid in that
// namespace (typically 2), which on the host is some other process or none at all. Map it back
// through `NSpid` (host pid first, innermost last), keeping only a process whose command line
// names this test's stage root: `--parallel` runs other files' sandboxed children beside it.
export function hostPidOf(reported: number, stageRoot: string): number {
  if (process.platform !== "linux") return reported;
  const matches: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const nsLine = readFileSync(`/proc/${entry}/status`, "utf8")
        .split("\n")
        .find((l) => l.startsWith("NSpid:"));
      const ids = nsLine?.slice("NSpid:".length).trim().split(/\s+/).map(Number) ?? [];
      if (ids.length < 2 || ids.at(-1) !== reported) continue;
      if (!readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(stageRoot)) continue;
      matches.push(Number(entry));
    } catch {
      // The process exited between readdir and read.
    }
  }
  expect(matches).toHaveLength(1);
  return matches[0] ?? reported;
}

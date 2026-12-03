/**
 * Every CLI gateway connection is a `ProvingIpcClient` (design `2026-12-02-ipc-secret-channel-design.md`
 * §5.2 "enforcement point, not opt-in"): a raw `IPCClient`, `NimbusClient` or `MockClient` would send
 * a secret method without proving the gateway first.
 *
 * The rule is on the VALUE import, not on `new X(`: an aliased import (`IPCClient as Real`) or the
 * class handed over as a value (`{ IpcClient: IPCClient }`) builds a raw client without that text.
 * `import type` is fine — a type cannot construct anything.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const CLI_SRC = join(import.meta.dir, "..", "..");
const ALLOWED = new Set([
  join(CLI_SRC, "lib", "ipc-proof", "proving-ipc-client-impl.ts"),
  // The re-export point itself (tests mock it); nothing in it constructs a client.
  join(CLI_SRC, "ipc-client", "index.ts"),
]);
const RAW_CLASSES = new Set(["IPCClient", "NimbusClient", "MockClient"]);
const TRANSPORT_MODULE = /(^@nimbus-dev\/client$)|(ipc-client\/index\.ts$)/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sourceFiles(p));
    else if (
      /\.tsx?$/.test(e.name) &&
      !/\.test\.tsx?$/.test(e.name) &&
      !e.name.endsWith(".test-support.ts")
    ) {
      out.push(p);
    }
  }
  return out;
}

/** The raw client classes a source file imports AS VALUES from the transport. */
export function rawValueImports(text: string): string[] {
  const found: string[] = [];
  const named = /import\s+(type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g;
  for (const m of text.matchAll(named)) {
    if (m[1] !== undefined || !TRANSPORT_MODULE.test(m[3] ?? "")) continue;
    for (const raw of (m[2] ?? "").split(",")) {
      const spec = raw.trim();
      if (spec === "" || spec.startsWith("type ")) continue;
      const name = spec.split(/\s+as\s+/)[0]?.trim() ?? "";
      if (RAW_CLASSES.has(name)) found.push(name);
    }
  }
  const star = /import\s+\*\s+as\s+\w+\s+from\s*["']([^"']+)["']/g;
  for (const m of text.matchAll(star)) {
    if (TRANSPORT_MODULE.test(m[1] ?? "")) found.push("* (namespace)");
  }
  return found;
}

describe("no raw gateway client in the CLI", () => {
  test("only ProvingIpcClient imports a raw client class as a value", () => {
    const offenders: string[] = [];
    for (const f of sourceFiles(CLI_SRC)) {
      if (ALLOWED.has(f)) continue;
      for (const name of rawValueImports(readFileSync(f, "utf8"))) {
        offenders.push(`${relative(CLI_SRC, f).replaceAll("\\", "/")}: ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("the detector sees aliases and value lists, and ignores type imports", () => {
    expect(rawValueImports('import { IPCClient as Real } from "../ipc-client/index.ts";')).toEqual([
      "IPCClient",
    ]);
    expect(rawValueImports('import { x, NimbusClient } from "@nimbus-dev/client";')).toEqual([
      "NimbusClient",
    ]);
    expect(rawValueImports('import * as c from "@nimbus-dev/client";')).toEqual(["* (namespace)"]);
    expect(rawValueImports('import type { IPCClient } from "../ipc-client/index.ts";')).toEqual([]);
    expect(
      rawValueImports('import { type IPCClient, jsonRpcErrorCode } from "@nimbus-dev/client";'),
    ).toEqual([]);
    expect(rawValueImports('import { IPCClient } from "./elsewhere.ts";')).toEqual([]);
  });

  test("the scan sees the CLI sources (it cannot pass by reading nothing)", () => {
    const files = sourceFiles(CLI_SRC).map((f) => relative(CLI_SRC, f).replaceAll("\\", "/"));
    expect(files).toContain("lib/rpc-timeouts.ts");
    expect(files).toContain("mcp/adapter.ts");
    // A .tsx source is a source too: the Ink TUI connects to the gateway.
    expect(files).toContain("commands/tui.tsx");
    expect(files.length).toBeGreaterThan(100);
  });
});

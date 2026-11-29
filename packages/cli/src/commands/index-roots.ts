import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { withGatewayIpc } from "../lib/with-gateway-ipc.ts";
import { getCliPlatformPaths } from "../paths.ts";

/**
 * `nimbus index add | list | remove` — the roots `nimbus index add` registers.
 *
 * `add` goes through the gateway (`filesystem.ensureRoot` checks the folder is a git repo). `list`
 * and `remove` edit the same `registered-roots.json` in the config directory directly: the gateway
 * only reads that file when it starts (the roots take effect on the next start), so a CLI-side edit
 * is exactly as authoritative as an IPC call would be, and needs no gateway at all — which is also
 * what an owner undoing a registration usually has. Roots from `[[filesystem.roots]]` in
 * nimbus.toml are NOT in this file and are never touched here.
 */

const REGISTERED_ROOTS_FILE = "registered-roots.json";

export async function runIndexAdd(args: string[]): Promise<void> {
  const raw = args[0];
  if (raw === undefined || raw === "" || raw.startsWith("-")) {
    throw new Error("Usage: nimbus index add <path>");
  }
  const path = resolve(raw);
  const result = await withGatewayIpc((c) =>
    c.call<{ path: string; added: boolean }>("filesystem.ensureRoot", { path }),
  );
  console.log(
    result.added ? `Registered blame root: ${result.path}` : `Already registered: ${result.path}`,
  );
}

function rootsFile(configDir: string): string {
  return join(configDir, REGISTERED_ROOTS_FILE);
}

export function readRegisteredRoots(configDir: string): string[] {
  const file = rootsFile(configDir);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Real-path when the folder still exists, otherwise just resolved — a deleted repo must stay removable. */
function normalizeForCompare(p: string): string {
  let r: string;
  try {
    r = realpathSync(resolve(p));
  } catch {
    r = resolve(p);
  }
  if (r.startsWith("\\\\?\\")) r = r.slice(4);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

/** Drop every entry equal to `target`; returns the removed entries (empty when nothing matched). */
export function removeRegisteredRoot(configDir: string, target: string): string[] {
  const all = readRegisteredRoots(configDir);
  const want = normalizeForCompare(target);
  const kept = all.filter((p) => normalizeForCompare(p) !== want);
  const removed = all.filter((p) => normalizeForCompare(p) === want);
  if (removed.length > 0) {
    writeFileSync(rootsFile(configDir), `${JSON.stringify(kept, null, 2)}\n`, "utf8");
  }
  return removed;
}

export function runIndexRoots(sub: "list" | "remove", args: string[], configDir?: string): void {
  const dir = configDir ?? getCliPlatformPaths().configDir;
  if (sub === "list") {
    const roots = readRegisteredRoots(dir);
    if (args.includes("--json")) {
      console.log(JSON.stringify({ roots }, null, 2));
    } else if (roots.length === 0) {
      console.log("No registered roots. Add one with: nimbus index add <path>");
    } else {
      console.log("Registered roots (added with `nimbus index add`):");
      for (const r of roots) console.log(`  ${r}`);
    }
    return;
  }
  const raw = args[0];
  if (raw === undefined || raw === "" || raw.startsWith("-")) {
    throw new Error("Usage: nimbus index remove <path>");
  }
  const removed = removeRegisteredRoot(dir, raw);
  if (removed.length === 0) {
    throw new Error(
      `No registered root matches ${resolve(raw)}. See: nimbus index list ` +
        "(roots from [[filesystem.roots]] in nimbus.toml are removed by editing that file).",
    );
  }
  for (const r of removed) console.log(`Removed registered root: ${r}`);
  console.log("Takes effect the next time the gateway starts (nimbus stop && nimbus start).");
}

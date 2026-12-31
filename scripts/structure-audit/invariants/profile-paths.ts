// Static rule for truly separate profiles, step 1: who may name the two folders that do not move
// with a profile (`runtimeDir`, `baseConfigDir`), and who may work out the active profile. It has
// no invariant number yet.

import { stripComments } from "../lib.ts";
import type { FileEntry, Violation } from "./_shared.ts";

// Rule `profile-folder-readers`. A new reader is a decision: with a separate profile, `dataDir` and
// `configDir` belong to the profile, and these two do not. A file that wants one of them says why in
// review and is added here. Rule `profile-resolved-once`. The paths resolver chooses the profile;
// everything else is handed it. Stated bound: a text scan of the names, so a value passed on under
// another name is not followed.
const GATEWAY = "packages/gateway/src/";
const CLI = "packages/cli/src/";

const under = (root: string, ...files: string[]): string[] => files.map((f) => `${root}${f}`);

export const PROFILE_FOLDER_READERS: readonly string[] = [
  ...under(
    GATEWAY,
    "platform/paths.ts",
    "platform/demo-root.ts",
    "platform/dirs.ts",
    // Where the diagnostics of a failed boot go.
    "platform/boot-paths.ts",
    "platform/gateway-state-file.ts",
    "platform/assemble.ts",
    "platform/assemble/index-boot.ts",
    "updater/desktop-migration-record.ts",
    // The downloaded models: one copy for every profile.
    "embedding/create-embedding-runtime.ts",
    "embedding/create-routing-runtime.ts",
    "embedding/lazy-scheduler.ts",
    "embedding/worker-bridge.ts",
    "ipc/index-reembed-rpc.ts",
    // The IPC proof key, and the folder handed to it.
    "ipc/server/options.ts",
    "ipc/server/server.ts",
    "ipc/server/dispatchers/index-rpcs.ts",
    "config/layered-config.ts",
    // A local variable for `XDG_RUNTIME_DIR`, not the profile folder.
    "connectors/lazy-mesh/iac-runner/iac-roots.ts",
    "platform/notifications/linux.ts",
  ),
  ...under(
    CLI,
    "paths.ts",
    "lib/demo-root.ts",
    "lib/gateway-process.ts",
    "lib/gw-state-helpers.ts",
    "lib/ipc-proof/proving-ipc-client-impl.ts",
    "commands/profile.ts",
    // The update request for the desktop app: one app and one update for every profile.
    "commands/update-desktop.ts",
  ),
];

const RESOLVERS: ReadonlyArray<{ re: RegExp; allowed: readonly string[] }> = [
  {
    re: /\bresolveActiveProfile\b/g,
    // `layered-config.ts` falls back to it only for a reader that was handed no booted paths.
    allowed: under(
      GATEWAY,
      "config/active-profile.ts",
      "platform/paths.ts",
      "config/layered-config.ts",
    ),
  },
  {
    re: /\b(?:resolveCliActiveProfile(?:WithSource)?|readCliProfile)\b/g,
    allowed: under(CLI, "lib/active-profile.ts", "paths.ts"),
  },
];

const FOLDER_RE = /\b(?:runtimeDir|baseConfigDir)\b/g;

const inScope = (f: FileEntry): boolean =>
  (f.relPath.startsWith(GATEWAY) || f.relPath.startsWith(CLI)) &&
  !f.relPath.endsWith(".test.ts") &&
  !f.relPath.endsWith(".test-helpers.ts") &&
  !f.relPath.includes("/testing/");

function scanFile(f: FileEntry, out: Violation[]): void {
  const commentFree = stripComments(f.contents);
  const add = (rule: string, index: number | undefined): void => {
    const line = commentFree.slice(0, index).split("\n").length;
    const snippet = (f.contents.split("\n")[line - 1] ?? "").trim();
    out.push({ rule, file: f.relPath, line, snippet });
  };
  if (!PROFILE_FOLDER_READERS.includes(f.relPath)) {
    for (const m of commentFree.matchAll(FOLDER_RE)) add("profile-folder-readers", m.index);
  }
  for (const r of RESOLVERS.filter((x) => !x.allowed.includes(f.relPath))) {
    for (const m of commentFree.matchAll(r.re)) add("profile-resolved-once", m.index);
  }
}

export function checkProfilePaths(files: readonly FileEntry[]): Violation[] {
  const out: Violation[] = [];
  for (const f of files.filter(inScope)) scanFile(f, out);
  return out;
}

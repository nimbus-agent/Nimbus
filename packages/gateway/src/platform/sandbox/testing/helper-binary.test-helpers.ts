/** Where the Linux sandbox helper is built, and whether it answers its own self-check. */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const IS_LINUX = process.platform === "linux";
export const HELPER_DIR = join(import.meta.dir, "../../../../src-native/sandbox-helper");
export const HELPER = join(HELPER_DIR, "nimbus-sandbox-helper");

export function helperBuilt(): boolean {
  if (!IS_LINUX || !existsSync(HELPER)) return false;
  // windows-console-ok: this suite runs only on Linux, where the flag is ignored.
  const r = spawnSync(HELPER, ["--check"], { encoding: "utf8" });
  return r.status === 0 && r.stdout === "OK\n";
}

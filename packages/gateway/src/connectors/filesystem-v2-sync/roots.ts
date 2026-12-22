// What the filesystem passes share about a configured root.

import { existsSync } from "node:fs";
import { join } from "node:path";

export const SERVICE_ID = "filesystem";

export function isGitRepo(root: string): boolean {
  return existsSync(join(root, ".git"));
}

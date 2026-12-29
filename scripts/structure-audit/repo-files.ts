/** The files of the repository as a check should see them: tracked ones and new ones that are not ignored. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./lib.ts";

export interface RepoFile {
  readonly path: string;
  readonly contents: string;
}

export function repoFiles(roots: readonly string[], wanted: (path: string) => boolean): RepoFile[] {
  // `-z`: literal NUL-separated paths. Without it Git quotes unusual names, which then escape the check.
  const listed = Bun.spawnSync(
    ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...roots],
    { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe", windowsHide: true },
  );
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed: ${listed.stderr.toString()}`);
  const files: RepoFile[] = [];
  for (const path of listed.stdout.toString().split("\0")) {
    if (path === "" || !wanted(path)) continue;
    try {
      files.push({ path, contents: readFileSync(join(REPO_ROOT, path), "utf8") });
    } catch (err) {
      // Only a file deleted in the working tree is left out. Any other failure ends the check: "gone"
      // would let `--update` drop its entry.
      if ((err as { code?: unknown }).code !== "ENOENT") throw err;
    }
  }
  return files;
}

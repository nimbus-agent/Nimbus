import { closeSync, constants, fsyncSync, openSync, realpathSync } from "node:fs";

/**
 * Where the OPEN file is. Linux answers for the descriptor itself, so a folder swapped after the open
 * cannot make another file's path pass a check. Elsewhere it is the path the file was opened by.
 */
export function realPathOfOpen(
  fd: number,
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return realpathSync(platform === "linux" ? `/proc/self/fd/${String(fd)}` : path);
}

/** A rename is only durable once its folder is synced. Windows cannot open a folder to sync it. */
export function syncFolder(dir: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") return;
  const fd = openSync(dir, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

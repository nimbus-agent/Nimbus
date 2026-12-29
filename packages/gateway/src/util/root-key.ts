import { sha256Hex } from "./sha256-hex.ts";

/** The key a configured root folder has in the folder cursors: its path's SHA-256, first 16 hex digits. */
export function rootKey(root: string): string {
  return sha256Hex(root).slice(0, 16);
}

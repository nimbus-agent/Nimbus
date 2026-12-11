/**
 * Path spellings for the Linux network forwarder's refusal rules (`linux-forwarder.ts`): a path is
 * compared both as written and as `realpath` resolves it, with trailing slashes trimmed. Moved out
 * of `linux-forwarder.ts` unchanged (file-size baseline).
 */
import { posix } from "node:path";

export function trimmed(path: string): string {
  const normal = posix.normalize(path);
  return normal.length > 1 && normal.endsWith("/") ? normal.slice(0, -1) : normal;
}

export function isAtOrAbove(path: string, other: string): boolean {
  if (path === "/" || path === other) return true;
  return other.startsWith(`${path}/`);
}

export function spellingsOf(path: string, realpath: (p: string) => string): string[] {
  const literal = trimmed(path);
  try {
    return [literal, trimmed(realpath(path))];
  } catch {
    return [literal];
  }
}

import { restrictPipeToOwnerWin32 } from "./win32-owner-only-pipe.ts";

/**
 * The call that leaves a listening named pipe to the account that owns it. Windows only: a unix
 * socket is kept private by its own mode and folder.
 */
export function pipeOwnerRule(
  os: NodeJS.Platform = process.platform,
): ((pipe: string) => void) | undefined {
  return os === "win32" ? restrictPipeToOwnerWin32 : undefined;
}

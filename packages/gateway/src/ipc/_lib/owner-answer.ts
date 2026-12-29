import type { ClientKind } from "../server/client-kind.ts";
import { isOwnerWriteKind } from "./owner-kinds.ts";

/**
 * Refuses the answer to an owner prompt unless the connection declared `cli` or `ui` (I63). A handler
 * calls this before it reads a param, so the refused connection learns nothing about the request,
 * which stays open for the owner.
 */
export function requireOwnerAnswer(
  kind: ClientKind,
  method: string,
  code: string,
  ErrorClass: new (rpcCode: number, message: string) => Error,
): void {
  if (isOwnerWriteKind(kind)) return;
  throw new ErrorClass(
    -32000,
    `${code}: ${method} takes an answer only from the owner's CLI and desktop, on a connection that declared its kind`,
  );
}

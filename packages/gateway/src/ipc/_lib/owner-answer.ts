import type { ClientKind } from "../server/client-kind.ts";
import { isOwnerWriteKind } from "./owner-kinds.ts";

type RpcErrorClass = new (rpcCode: number, message: string) => Error;

/** Who on this computer may call each method of a namespace: every program, or only the owner. */
export type CallerByMethod = Readonly<Record<string, "any" | "owner">>;

/**
 * Refuses a method that only the owner's CLI and desktop may call (I63), unless the connection
 * declared `cli` or `ui`. A dispatcher asks this first: before a param is read, before a prompt is
 * raised.
 */
export function requireOwnerCaller(
  kind: ClientKind,
  method: string,
  code: string,
  ErrorClass: RpcErrorClass,
): void {
  if (isOwnerWriteKind(kind)) return;
  throw new ErrorClass(
    -32000,
    `${code}: ${method} is only for the owner's CLI and desktop, on a connection that declared its kind`,
  );
}

/** {@link requireOwnerCaller} for a method that `table` gives to the owner. One it does not name is unknown. */
export function requireListedCaller(
  table: CallerByMethod,
  kind: ClientKind,
  method: string,
  code: string,
  ErrorClass: RpcErrorClass,
): void {
  if (Object.hasOwn(table, method) && table[method] === "owner") {
    requireOwnerCaller(kind, method, code, ErrorClass);
  }
}

/**
 * Refuses the answer to an owner prompt unless the connection declared `cli` or `ui` (I63). A handler
 * calls this before it reads a param, so the refused connection learns nothing about the request,
 * which stays open for the owner.
 */
export function requireOwnerAnswer(
  kind: ClientKind,
  method: string,
  code: string,
  ErrorClass: RpcErrorClass,
): void {
  if (isOwnerWriteKind(kind)) return;
  throw new ErrorClass(
    -32000,
    `${code}: ${method} takes an answer only from the owner's CLI and desktop, on a connection that declared its kind`,
  );
}

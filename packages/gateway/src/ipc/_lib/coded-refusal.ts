import { RpcMethodError } from "../server/rpc-error.ts";

/** A refusal whose `code` a program can read. */
export function codedRefusal(code: string, message: string): RpcMethodError {
  return new RpcMethodError(-32001, message, { code });
}

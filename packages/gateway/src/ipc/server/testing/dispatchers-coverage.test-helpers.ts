// The context builder shared by the dispatchers-coverage test files.
import type { ServerCtx } from "../context.ts";
import { makeCtx as makeCtxWithNotifications } from "./dispatchers.test-helpers.ts";

export function makeCtx(overrides: Partial<ServerCtx["options"]> = {}): ServerCtx {
  return makeCtxWithNotifications(overrides).ctx;
}

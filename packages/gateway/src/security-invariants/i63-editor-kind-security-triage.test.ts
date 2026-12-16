// I63 for `security.triage` (Phase 12 slice 5): the one IPC door to the four security triage writes is an
// owner-only write, so a declared `editor` connection is refused it, as every other non-owner kind is,
// before any param is read or any executor is made. Beside `i63-editor-kind.test.ts`, which lists the
// incident writes; the routing, LAN, demo and Tauri pins are in `ipc/server/dispatchers-security-triage.test.ts`.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";

import {
  dispatchSecurityTriageRpc,
  type SecurityTriageRpcCtx,
  SecurityTriageRpcError,
} from "../ipc/security-triage-rpc.ts";

const db = new Database(":memory:");
afterEach(() => {
  made.length = 0;
});
const made: string[] = [];

const CTX: SecurityTriageRpcCtx = {
  db,
  makeExecutor: ({ clientId }) => {
    made.push(clientId);
    throw new Error("an executor was made for a refused kind");
  },
  ready: () => true,
  projectRepos: () => ({}),
  sonarqubeBase: async () => null,
};

describe("I63 — security.triage is an owner-only write", () => {
  test("editor, and every other non-owner kind, is refused before any param is read", async () => {
    for (const kind of ["editor", "mcp", "http", "chatops", "fleet", "push", "unknown"] as const) {
      const out = dispatchSecurityTriageRpc(
        "security.triage",
        { finding: "semgrep:abc", verb: "review" },
        CTX,
        { kind, clientId: "c1" },
      );
      const err = await out.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err, kind).toBeInstanceOf(SecurityTriageRpcError);
      expect((err as SecurityTriageRpcError).message, kind).toStartWith(
        "ERR_SECURITY_FORBIDDEN_CLIENT: ",
      );
    }
    expect(made).toEqual([]);
  });
});

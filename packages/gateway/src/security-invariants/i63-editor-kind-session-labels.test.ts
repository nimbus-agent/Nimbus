/**
 * I63, session titles and pins (Phase 8.5): `session.setTitle` and `session.setPinned` are the owner's labels on
 * the owner's own sessions. They are served to the owner read kinds (`cli`, `ui`, `editor`) and refused to every
 * other kind, an undeclared connection included, before the params are read and before the store is touched.
 * Driven against a real store on a migrated database, and through the server's router so the connection's own
 * declared kind is what decides.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import type { ClientKind } from "../ipc/server/client-kind.ts";
import type { ServerCtx } from "../ipc/server/context.ts";
import { tryDispatchSessionRpc } from "../ipc/server/dispatchers/phase4-router.ts";
import { RpcMethodError } from "../ipc/server/rpc-error.ts";
import { SessionMemoryStore } from "../memory/session-memory-store.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

function seeded(): { db: Database; store: SessionMemoryStore } {
  const db = new Database(":memory:");
  dbs.push(db);
  runIndexedSchemaMigrations(db, 115);
  db.run(
    `INSERT INTO session_memory (session_id, chunk_text, vec_rowid, role, created_at)
     VALUES ('s1', 'hello', 0, 'user', 1)`,
  );
  const store = new SessionMemoryStore({ db, dims: 384, embedText: () => Promise.resolve(null) });
  return { db, store };
}

/** A router context whose only live parts are the session store and the connection's declared kind. */
function ctxFor(store: SessionMemoryStore, kind: ClientKind): ServerCtx {
  return {
    options: { sessionMemoryStore: store },
    getClientKind: () => kind,
  } as unknown as ServerCtx;
}

const CALLS = [
  ["session.setTitle", { sessionId: "s1", title: "Fix login" }],
  ["session.setPinned", { sessionId: "s1", pinned: true }],
] as const;

describe("I63 session.setTitle / session.setPinned", () => {
  test("editor, cli and ui are served both methods, which write the label", async () => {
    for (const kind of ["editor", "cli", "ui"] as const) {
      const { store } = seeded();
      for (const [method, params] of CALLS) {
        await expect(
          tryDispatchSessionRpc(ctxFor(store, kind), method, params, "c1"),
        ).resolves.toMatchObject({ ok: true, sessionId: "s1" });
      }
      expect(store.listSessions()[0]).toMatchObject({ title: "Fix login", pinned: true });
    }
  });

  test("every other kind, undeclared included, is refused before any query", async () => {
    for (const kind of ["mcp", "unknown", "http", "chatops", "fleet", "push"] as const) {
      for (const [method] of CALLS) {
        const { db, store } = seeded();
        const query = spyOn(db, "query");
        const prepare = spyOn(db, "prepare");
        const run = spyOn(db, "run");
        // Invalid params too: the kind is checked first.
        const call = tryDispatchSessionRpc(ctxFor(store, kind), method, { bogus: 1 }, "c1");
        await expect(call).rejects.toBeInstanceOf(RpcMethodError);
        await expect(
          tryDispatchSessionRpc(ctxFor(store, kind), method, { bogus: 1 }, "c1"),
        ).rejects.toMatchObject({ rpcCode: -32000 });
        await expect(
          tryDispatchSessionRpc(ctxFor(store, kind), method, { bogus: 1 }, "c1"),
        ).rejects.toThrow(/^ERR_SESSION_FORBIDDEN_CLIENT: /);
        expect(query).toHaveBeenCalledTimes(0);
        expect(prepare).toHaveBeenCalledTimes(0);
        expect(run).toHaveBeenCalledTimes(0);
      }
    }
  });
});

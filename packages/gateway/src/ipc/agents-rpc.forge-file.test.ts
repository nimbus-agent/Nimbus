import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { dispatchAgentsRpc } from "./agents-rpc.ts";
import { freshDb, makeCtx } from "./testing/agents-rpc.test-helpers.ts";

/**
 * Every URL-shaped agent param goes through `requireUrlArm`, which rejects userinfo.
 *
 * Pinned across ALL THREE call sites rather than once: the guard is shared today, and this
 * is what fails if someone later inlines a fourth arm's validation instead of reusing it.
 * A `user:pass@` URL forwarded downstream would land plaintext credentials in a brief's
 * rendered query and in the egress ledger.
 */
describe("credentials never survive a URL param", () => {
  const CREDENTIALED = "https://user:secret@acme.atlassian.net/browse/A-1";

  test("why rejects userinfo on both URL arms", async () => {
    const ctx = makeCtx(freshDb());
    for (const params of [{ prUrl: CREDENTIALED }, { itemUrl: CREDENTIALED }]) {
      await expect(dispatchAgentsRpc("agents.why", params, ctx)).rejects.toThrow(/userinfo/);
    }
  });

  test("expert rejects userinfo on itemUrl", async () => {
    const ctx = makeCtx(freshDb());
    await expect(
      dispatchAgentsRpc("agents.expert", { itemUrl: CREDENTIALED }, ctx),
    ).rejects.toThrow(/userinfo/);
  });

  test("ownership rejects userinfo on itemUrl", async () => {
    const ctx = makeCtx(freshDb());
    await expect(
      dispatchAgentsRpc("agents.ownership", { itemUrl: CREDENTIALED }, ctx),
    ).rejects.toThrow(/userinfo/);
  });

  test("the secret never appears in the rejection message", async () => {
    const ctx = makeCtx(freshDb());
    const err = await dispatchAgentsRpc("agents.why", { itemUrl: CREDENTIALED }, ctx).catch(
      (e: unknown) => e,
    );
    expect(String((err as Error).message)).not.toContain("secret");
  });
});

/**
 * The forge-file arm: `{ service, repo, refAndPath }` instead of a local `{ file }`.
 *
 * A browser has a forge coordinate and nothing else — it does not know the reader's
 * filesystem and must not guess at one. `requireFileParam` resolves the coordinate against
 * the checkout before any agent sees it, so the agents keep taking a local path.
 */
describe("the forge-file arm", () => {
  function seedCheckout(db: Database): void {
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES ('ws:/r', 'workspace', 'filesystem:/r', '/r', 'filesystem', '{}')",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES ('repo:g', 'repo', 'github:acme/web', 'acme/web', 'github', '{}')",
    );
    db.run(
      "INSERT INTO graph_relation (from_id, to_id, type, created_at) VALUES ('ws:/r', 'repo:g', 'tracks_remote', 0)",
    );
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES ('file:/r:src/foo.ts', 'source_file', 'file:/r:src/foo.ts', 'src/foo.ts', 'filesystem', '{}')",
    );
  }

  const COORD = { service: "github", repo: "acme/web", refAndPath: "main/src/foo.ts" };

  test("ghost and conflicts accept a forge coordinate", async () => {
    const db = freshDb();
    seedCheckout(db);
    const ctx = makeCtx(db);
    for (const method of ["agents.ghost", "agents.conflicts"]) {
      const out = await dispatchAgentsRpc(method, COORD, ctx);
      expect(out.kind).toBe("hit");
    }
  });

  test("an untracked remote and an unindexed path are distinguishable on the wire", async () => {
    const empty = makeCtx(freshDb());
    await expect(dispatchAgentsRpc("agents.ghost", COORD, empty)).rejects.toThrow(
      /remote_not_tracked/,
    );

    const db = freshDb();
    seedCheckout(db);
    await expect(
      dispatchAgentsRpc("agents.ghost", { ...COORD, refAndPath: "main/src/nope.ts" }, makeCtx(db)),
    ).rejects.toThrow(/file_not_indexed/);
  });

  test("the two shapes are mutually exclusive", async () => {
    const db = freshDb();
    seedCheckout(db);
    await expect(
      dispatchAgentsRpc("agents.ghost", { ...COORD, file: "src/foo.ts" }, makeCtx(db)),
    ).rejects.toThrow(/mutually exclusive/);
  });

  test("a local file path still works, unchanged", async () => {
    const db = freshDb();
    const out = await dispatchAgentsRpc("agents.ghost", { file: "src/foo.ts" }, makeCtx(db));
    expect(out.kind).toBe("hit");
  });

  // That this shape asks no teammate, with a space named or without, is I36:
  // `security-invariants/i36-browser-file-question.test.ts`.
});

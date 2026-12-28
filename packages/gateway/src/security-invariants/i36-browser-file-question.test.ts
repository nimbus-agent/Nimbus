import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  pairTeammate,
  syncItem,
  syncSymbol,
  TEAM_SPACE,
} from "../agents/testing/teammate.test-helpers.ts";
import { LocalIndex } from "../index/local-index.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { dispatchAgentsRpc } from "../ipc/agents-rpc.ts";

describe("I36 — a browser-reachable file question never reaches the federation", () => {
  // BEHAVIOURAL, not an import check: a grep would pass against a guard that read the value and
  // threw nothing. `agents.ghost` and `agents.conflicts` ask paired teammates, in every known
  // space when none is named, and the forge shape is what a browser — HTTP, `agents` scope — can
  // produce. A teammate is paired and a space is known in every test here: without both there is
  // nobody to ask, and "nothing was sent" would hold for any code.
  const COORD = { service: "github", repo: "acme/web", refAndPath: "main/src/foo.ts" };
  const AGENTS = ["agents.ghost", "agents.conflicts"] as const;

  let db: Database;
  let index: LocalIndex;
  let bob: ReturnType<typeof pairTeammate>;

  /** Runs one report to its end and returns what its brief says is missing. */
  async function ask(method: string, params: Record<string, unknown>): Promise<readonly string[]> {
    const done = Promise.withResolvers<unknown>();
    await dispatchAgentsRpc(method, params, {
      db,
      index,
      sendOverWire: bob.sendOverWire,
      notify: (event, p) => {
        if (event.endsWith(".briefReady")) done.resolve((p as { findings: unknown }).findings);
        else done.reject(new Error(`${event}: ${JSON.stringify(p)}`));
      },
    });
    const brief = (await done.promise) as { readonly gaps: readonly { detail: string }[] };
    return brief.gaps.map((gap) => gap.detail);
  }

  beforeEach(async () => {
    db = openMigratedMemoryDb();
    index = new LocalIndex(db);
    bob = pairTeammate(index);
    // A checkout of acme/web at /work/web that holds src/foo.ts.
    syncSymbol(db, "src/foo.ts", "foo");
    db.run(
      "INSERT INTO graph_entity (id, type, external_id, label, service, metadata) VALUES ('repo:g', 'repo', 'github:acme/web', 'acme/web', 'github', '{}')",
    );
    db.run(
      `INSERT INTO graph_relation (from_id, to_id, type, created_at)
       SELECT id, 'repo:g', 'tracks_remote', 0 FROM graph_entity WHERE type = 'workspace'`,
    );
    syncItem(bob.db, {
      service: "github",
      type: "pr",
      externalId: "acme/web#1",
      title: "Fix foo.ts",
      modifiedAt: 1,
    });
    // One question by a local path makes the teammate's space a known one.
    await ask("agents.ghost", { file: "src/foo.ts", namespaces: [TEAM_SPACE] });
  });

  afterEach(() => {
    bob.db.close();
    db.close();
  });

  test.each(AGENTS)("%s: a forge coordinate carrying namespaces is REFUSED", async (method) => {
    const before = bob.asked.length;
    // Both spellings the parser accepts.
    for (const extra of [{ namespaces: [TEAM_SPACE] }, { namespace: TEAM_SPACE }]) {
      await expect(ask(method, { ...COORD, ...extra })).rejects.toThrow(/locally only/);
    }
    expect(bob.asked).toHaveLength(before);
  });

  test.each(AGENTS)("%s: a forge coordinate alone asks nobody, and says so", async (method) => {
    const before = bob.asked.length;
    expect(await ask(method, COORD)).toEqual([
      expect.stringContaining("no teammate was asked: a file named by its page on a code host"),
    ]);
    expect(bob.asked).toHaveLength(before);
  });

  test.each(AGENTS)("%s: the bound is on the SHAPE: a local path does ask", async (method) => {
    const before = bob.asked.length;
    await ask(method, { file: "src/foo.ts" });
    expect(bob.asked.length).toBeGreaterThan(before);
  });
});

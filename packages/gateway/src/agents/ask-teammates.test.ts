// `ghost` and `conflicts` asked through the real entry point, answered by a teammate's real query gate, on rows a
// sync writes. Their own test files check the parts with ready-made answers.
import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { buildDefaultFleetDispatch, buildFleetInvoker } from "../fleet/fleet-invoker.ts";
import { createFleetRemoteBudget } from "../fleet/fleet-synthesis-router.ts";
import { JOB } from "../fleet/testing/fleet-invoker.test-helpers.ts";
import { LocalIndex } from "../index/local-index.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { type AgentsRpcContext, dispatchAgentsRpc } from "../ipc/agents-rpc.ts";
import { pairTeammate, syncItem, syncSymbol, TEAM_SPACE } from "./testing/teammate.test-helpers.ts";

const FILE = "src/auth/session.ts";

let db: Database;
let index: LocalIndex;
let bob: ReturnType<typeof pairTeammate>;

beforeEach(() => {
  db = openMigratedMemoryDb();
  index = new LocalIndex(db);
  bob = pairTeammate(index);
});

afterEach(() => {
  bob.db.close();
  db.close();
});

type Agent = "ghost" | "conflicts";

interface Answer {
  /** The titles of what the teammate has on the file. */
  readonly titles: readonly string[];
  readonly gaps: readonly string[];
}

/** Runs one report to its end. */
async function run(
  agent: Agent,
  params: Record<string, unknown>,
  more: Partial<AgentsRpcContext> = {},
): Promise<Answer> {
  const done = Promise.withResolvers<unknown>();
  await dispatchAgentsRpc(`agents.${agent}`, params, {
    db,
    index,
    sendOverWire: bob.sendOverWire,
    notify: (method, p) => {
      if (method.endsWith(".briefReady")) done.resolve((p as { findings: unknown }).findings);
      else done.reject(new Error(`${method}: ${JSON.stringify(p)}`));
    },
    ...more,
  });
  const brief = (await done.promise) as {
    readonly gaps: readonly { readonly detail: string }[];
    readonly findings?: readonly { readonly context: readonly { readonly title: string }[] }[];
    readonly collisions?: readonly { readonly title: string }[];
  };
  const items =
    agent === "ghost" ? (brief.findings ?? []).flatMap((f) => f.context) : (brief.collisions ?? []);
  return { titles: items.map((it) => it.title), gaps: brief.gaps.map((gap) => gap.detail) };
}

function bobsPullRequest(number: number, title: string, body = ""): void {
  syncItem(bob.db, {
    service: "github",
    type: "pr",
    externalId: `acme/web#${number}`,
    title,
    bodyPreview: body,
    modifiedAt: 1_700_000_000_000 + number,
    metadata: { repo: "acme/web", number, state: "open" },
  });
}

describe.each(["ghost", "conflicts"] as const)(
  "nimbus %s, answered by a real teammate",
  (agent) => {
    test("finds a pull request that names a file whose symbols are indexed here", async () => {
      syncSymbol(db, FILE, "openSession");
      bobsPullRequest(1, "Fix the race in session.ts");
      expect((await run(agent, { file: FILE, namespaces: [TEAM_SPACE] })).titles).toEqual([
        "Fix the race in session.ts",
      ]);
    });

    test("finds a commit that names the file", async () => {
      syncSymbol(db, FILE, "openSession");
      syncItem(bob.db, {
        service: "filesystem",
        type: "git_commit",
        externalId: "0a1b_root",
        title: "session.ts: close the socket last",
        bodyPreview: "0a1b",
        modifiedAt: 1_700_000_000_000,
        metadata: { repoRoot: "/home/bob/web", sha: "0a1b" },
      });
      expect((await run(agent, { file: FILE, namespaces: [TEAM_SPACE] })).titles).toEqual([
        "session.ts: close the socket last",
      ]);
    });

    test("a file of the same name in another folder, or with a longer name, is another file", async () => {
      syncSymbol(db, FILE, "openSession");
      bobsPullRequest(1, "Tidy up", "Touches src/billing/session.ts only.");
      bobsPullRequest(2, "Rename user-session.ts");
      bobsPullRequest(3, "Snapshot session.ts.snap");
      bobsPullRequest(4, "Tidy up more", "See packages/web/src/auth/session.ts.");
      expect((await run(agent, { file: FILE, namespaces: [TEAM_SPACE] })).titles).toEqual([
        "Tidy up more",
      ]);
    });

    test("an item a teammate shares in two spaces is listed once", async () => {
      bob.share("project:geneva");
      bobsPullRequest(1, "Fix the race in session.ts");
      const both = await run(agent, { file: FILE, namespaces: [TEAM_SPACE, "project:geneva"] });
      expect(both).toEqual({ titles: ["Fix the race in session.ts"], gaps: [] });
    });

    test("a refusal that comes back for two spaces is told once", async () => {
      const neither = await run(agent, { file: FILE, namespaces: ["project:a", "project:b"] });
      expect(neither).toEqual({ titles: [], gaps: ["peer Bob: namespace_unknown"] });
      expect(bob.asked).toHaveLength(2);
    });

    test("a teammate whose items do not name the file learns nothing of it", async () => {
      syncSymbol(db, FILE, "openSession");
      bobsPullRequest(1, "Tidy up the invoices");
      await run(agent, { file: `/work/web/${FILE}`, namespaces: [TEAM_SPACE] });
      expect(bob.asked.map((question) => question.method)).toEqual(["federation.query"]);
      for (const kept of ["session", "openSession", "auth", "/work"]) {
        expect(JSON.stringify(bob.asked)).not.toContain(kept);
      }
    });

    test("one whose items name it is sent its name at most, never its path or its symbols", async () => {
      syncSymbol(db, FILE, "openSession");
      bobsPullRequest(1, "Fix the race in session.ts");
      await run(agent, { file: `/work/web/${FILE}`, namespaces: [TEAM_SPACE] });
      const [query, ...rest] = bob.asked;
      expect(JSON.stringify(query)).not.toContain("session");
      expect(rest).toEqual(
        agent === "conflicts"
          ? []
          : [{ method: "federation.expertise", params: { query: "session.ts", purpose: "ghost" } }],
      );
    });

    test("a night sweep asks no teammate, and the brief says so", async () => {
      syncSymbol(db, FILE, "openSession");
      bobsPullRequest(1, "Fix the race in session.ts");
      await run(agent, { file: FILE, namespaces: [TEAM_SPACE] });
      const askedBefore = bob.asked.length;
      const swept = await run(agent, { file: `openSession — ${FILE}` }, { sweep: true });
      expect(swept).toEqual({
        titles: [],
        gaps: ["no teammate was asked: a sweep stays on this machine"],
      });
      expect(bob.asked).toHaveLength(askedBefore);
    });

    test("a night job that names one file asks as the command does; one that sweeps does not", async () => {
      bobsPullRequest(1, "Fix the race in session.ts");
      await run(agent, { file: FILE, namespaces: [TEAM_SPACE] });
      const invoke = buildFleetInvoker({
        db,
        index,
        router: undefined,
        budget: createFleetRemoteBudget(false, 0),
        dispatch: buildDefaultFleetDispatch((method, params, ctx) =>
          dispatchAgentsRpc(method, params, { ...ctx, sendOverWire: bob.sendOverWire }),
        ),
      });
      const job = { ...JOB, agent, params: { file: FILE } };
      const askedBefore = bob.asked.length;
      const swept = await invoke({
        ...job,
        sweep: { kind: "symbols", maxSubjects: 1, pathPrefix: null },
      });
      expect(swept.status).toBe("done");
      expect(bob.asked).toHaveLength(askedBefore);
      expect(await invoke(job)).toMatchObject({
        status: "done",
        briefMarkdown: expect.stringContaining("Fix the race in session.ts"),
      });
    });

    test("with no space named, it asks in every space a teammate has answered in before", async () => {
      bobsPullRequest(1, "Fix the race in session.ts");
      await run(agent, { file: FILE, namespaces: [TEAM_SPACE] });
      expect((await run(agent, { file: FILE })).titles).toEqual(["Fix the race in session.ts"]);
    });
  },
);

test("ghost leaves out commits to a file no code here has, and says how many", async () => {
  const commit = { service: "filesystem", type: "git_commit", modifiedAt: 1_700_000_000_000 };
  syncItem(bob.db, { ...commit, externalId: "0a1b_root", title: "session.ts: first" });
  syncItem(bob.db, { ...commit, externalId: "0a1c_root", title: "session.ts: second" });
  bobsPullRequest(1, "Fix the race in session.ts");
  const brief = await run("ghost", { file: FILE, namespaces: [TEAM_SPACE] });
  expect(brief.titles).toEqual(["Fix the race in session.ts"]);
  expect(brief.gaps).toEqual([expect.stringContaining("teammates' commits left out: 2.")]);
});

test("ghost lists a teammate whose gateway gives no rank for so short a name", async () => {
  bobsPullRequest(1, "Fix lib/db on Windows");
  const brief = await run("ghost", { file: "lib/db", namespaces: [TEAM_SPACE] });
  expect(brief).toEqual({ titles: ["Fix lib/db on Windows"], gaps: [] });
});

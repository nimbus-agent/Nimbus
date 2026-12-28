import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { CURRENT_SCHEMA_VERSION } from "../index/local-index.ts";
import { runIndexedSchemaMigrations } from "../index/migrations/runner.ts";
import { resolveFileByRemote } from "../index/resolve-file-by-remote.ts";
import { runOwnershipPass } from "./ownership-pass.ts";
import {
  baseOpts,
  fakeSpawn,
  noRemote,
  ROOT,
  seedLine,
} from "./testing/ownership-pass.test-helpers.ts";

describe("runOwnershipPass", () => {
  let d: Database;
  beforeEach(() => {
    d = new Database(":memory:");
    runIndexedSchemaMigrations(d, CURRENT_SCHEMA_VERSION);
  });

  test("binds a service when the remote matches a configured URN", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    await runOwnershipPass(
      d,
      baseOpts({
        spawn: fakeSpawn("origin\n", "git@github.com:acme/api.git"),
        serviceRepoUrns: new Map([["checkout", ["github:acme/api"]]]),
      }),
    );
    const svc = d.query("SELECT COUNT(*) AS n FROM graph_entity WHERE type = 'service'").get() as {
      n: number;
    };
    expect(svc.n).toBe(1);
    const belongs = d
      .query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'belongs_to'")
      .get() as {
      n: number;
    };
    expect(belongs.n).toBe(1);
  });

  // A stale service-ownership edge is invisible to an edge-COUNT check, because
  // the re-emit upserts the same row — so this asserts on the OWNER identity.
  test("retires a service-ownership edge whose owner stopped touching the code", async () => {
    const bound = {
      spawn: fakeSpawn("origin\n", "git@github.com:acme/api.git"),
      serviceRepoUrns: new Map([["checkout", ["github:acme/api"]]]),
    };
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    await runOwnershipPass(d, baseOpts(bound));

    const serviceOwners = (): string[] =>
      (
        d
          .query(
            `SELECT p.external_id AS owner FROM graph_relation r
               JOIN graph_entity p ON p.id = r.from_id
               JOIN graph_entity s ON s.id = r.to_id
              WHERE r.type = 'owns' AND s.type = 'service'`,
          )
          .all() as { owner: string }[]
      ).map((x) => x.owner);
    expect(serviceOwners()).toEqual(["git:a@x.com"]);

    // A hands the file over entirely to B.
    d.run("DELETE FROM git_blame_line WHERE repo_root = ?", [ROOT]);
    seedLine(d, "src/a.ts", 1, "b@x.com", "B", 0);
    await runOwnershipPass(d, baseOpts(bound));
    expect(serviceOwners()).toEqual(["git:b@x.com"]);
  });

  // THE UNCONDITIONAL-PLACEMENT TEST. A service dropped from `serviceRepoUrns`
  // never appears in `serviceWeights`, so a clear folded into the per-service
  // emission loop would never visit it and its edges would survive forever.
  test("retires service-ownership edges when the config binding is removed", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    await runOwnershipPass(
      d,
      baseOpts({
        spawn: fakeSpawn("origin\n", "git@github.com:acme/api.git"),
        serviceRepoUrns: new Map([["checkout", ["github:acme/api"]]]),
      }),
    );
    const countServiceOwns = (): number =>
      (
        d
          .query(
            `SELECT COUNT(*) AS n FROM graph_relation r
               JOIN graph_entity s ON s.id = r.to_id
              WHERE r.type = 'owns' AND s.type = 'service'`,
          )
          .get() as { n: number }
      ).n;
    expect(countServiceOwns()).toBeGreaterThan(0);

    await runOwnershipPass(
      d,
      baseOpts({
        spawn: fakeSpawn("origin\n", "git@github.com:acme/api.git"),
        serviceRepoUrns: new Map<string, readonly string[]>(),
      }),
    );
    expect(countServiceOwns()).toBe(0);
  });

  // A re-pointed origin is an INSERT of a new edge, not an upsert of the old row
  // — so without a clear the workspace ends up claiming to track BOTH remotes,
  // and an edge-COUNT assertion that only checks "> 0" would pass.
  test("re-pointing a root's remote retires the previous tracks_remote edge", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    await runOwnershipPass(
      d,
      baseOpts({ spawn: fakeSpawn("origin\n", "git@github.com:acme/old.git") }),
    );
    await runOwnershipPass(
      d,
      baseOpts({ spawn: fakeSpawn("origin\n", "git@github.com:acme/new.git") }),
    );

    const tracked = d
      .query(
        `SELECT repo.external_id AS repo FROM graph_relation r
           JOIN graph_entity ws   ON ws.id   = r.from_id
           JOIN graph_entity repo ON repo.id = r.to_id
          WHERE r.type = 'tracks_remote' AND ws.external_id = ?`,
      )
      .all(`filesystem:${ROOT}`) as { repo: string }[];
    expect(tracked).toHaveLength(1);
    expect(tracked[0]?.repo).toBe("github:acme/new");
  });

  test("a GHES remote is tracked as a github repo only when its host is configured", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    const spawn = fakeSpawn("origin\n", "git@ghe.example.com:acme/web.git");
    const tracked = (): string[] =>
      (
        d
          .query(
            `SELECT repo.external_id AS repo FROM graph_relation r
               JOIN graph_entity repo ON repo.id = r.to_id
              WHERE r.type = 'tracks_remote'`,
          )
          .all() as { repo: string }[]
      ).map((r) => r.repo);
    await runOwnershipPass(d, baseOpts({ spawn }));
    expect(tracked()).toEqual([]);
    await runOwnershipPass(
      d,
      baseOpts({ spawn, extraForgeHosts: new Map([["ghe.example.com", "github"]]) }),
    );
    expect(tracked()).toEqual(["github:acme/web"]);
    // The forge coordinate carries no host, so the same coordinate now finds the workspace.
    const r = resolveFileByRemote(d, {
      service: "github",
      repo: "acme/web",
      refAndPath: "main/src/a.ts",
    });
    expect(r.ok || r.reason !== "remote_not_tracked").toBe(true);
  });

  // The `belongs_to` twin of the unconditional-placement test above: a service
  // dropped from `serviceRepoUrns` is absent from every per-service loop, so only
  // a clear scoped by relation type + both endpoint types can ever retire it.
  test("retires repo -> service belongs_to edges when the config binding is removed", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    const spawn = fakeSpawn("origin\n", "git@github.com:acme/api.git");
    await runOwnershipPass(
      d,
      baseOpts({ spawn, serviceRepoUrns: new Map([["checkout", ["github:acme/api"]]]) }),
    );
    const countRepoServiceBelongs = (): number =>
      (
        d
          .query(
            `SELECT COUNT(*) AS n FROM graph_relation r
               JOIN graph_entity repo ON repo.id = r.from_id
               JOIN graph_entity svc  ON svc.id  = r.to_id
              WHERE r.type = 'belongs_to' AND repo.type = 'repo' AND svc.type = 'service'`,
          )
          .get() as { n: number }
      ).n;
    expect(countRepoServiceBelongs()).toBe(1);

    await runOwnershipPass(
      d,
      baseOpts({ spawn, serviceRepoUrns: new Map<string, readonly string[]>() }),
    );
    expect(countRepoServiceBelongs()).toBe(0);
    const anyBelongs = d
      .query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'belongs_to'")
      .get() as { n: number };
    expect(anyBelongs.n).toBe(0);
  });

  // The clear must NOT live inside the `remote !== null` branch that re-emits the
  // edge: a root that loses `origin` entirely never enters that branch, so a
  // branch-local clear would leave the stale edge standing forever.
  test("a root that loses its remote has its tracks_remote edge retired", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    await runOwnershipPass(
      d,
      baseOpts({ spawn: fakeSpawn("origin\n", "git@github.com:acme/api.git") }),
    );
    const countTracks = (): number =>
      (
        d.query("SELECT COUNT(*) AS n FROM graph_relation WHERE type = 'tracks_remote'").get() as {
          n: number;
        }
      ).n;
    expect(countTracks()).toBe(1);

    await runOwnershipPass(d, baseOpts({ spawn: noRemote }));
    expect(countTracks()).toBe(0);
  });

  test("no remote still emits file ownership, just no service rollup", async () => {
    seedLine(d, "src/a.ts", 1, "a@x.com", "A", 0);
    const s = await runOwnershipPass(d, baseOpts());
    expect(s.rootsWithRemote).toBe(0);
    expect(s.servicesBound).toBe(0);
    expect(s.ownersEmitted).toBeGreaterThan(0);
  });
});

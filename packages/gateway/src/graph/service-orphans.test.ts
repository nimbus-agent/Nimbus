import { expect, test } from "bun:test";
import { upsertIndexedItemForSync } from "../index/item-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { resolvePersonForSync } from "../people/linker.ts";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import { upsertGraphEntityNamespaced, upsertGraphRelation } from "./relationship-graph.ts";

/** One merge request or pull request, with its author and repository. */
function indexPr(db: ReturnType<typeof openMemoryIndexDatabase>, service: string, login: string) {
  const authorId = resolvePersonForSync(
    db,
    service === "gitlab"
      ? { gitlabLogin: login, displayName: login }
      : { githubLogin: login, displayName: login },
  );
  upsertIndexedItemForSync(
    { db, depth: "full" },
    {
      service,
      type: "pr",
      externalId: `${service}-1`,
      title: "t",
      modifiedAt: 1,
      syncedAt: 1,
      authorId,
      metadata: { repo: "acme/shop", number: 1 },
    },
  );
}

test("removing a source removes the repository and the people only it led to, and nothing else", () => {
  const db = openMemoryIndexDatabase();
  const index = new LocalIndex(db);
  indexPr(db, "gitlab", "robin");
  indexPr(db, "github", "sam");
  const left = () =>
    db
      .query("SELECT type || ':' || label AS n FROM graph_entity WHERE type IN ('person','repo')")
      .all()
      .map((r) => (r as { n: string }).n)
      .sort();
  expect(left()).toEqual(["person:robin", "person:sam", "repo:acme/shop", "repo:acme/shop"]);

  index.removeConnectorIndexData("gitlab");
  expect(left()).toEqual(["person:sam", "repo:acme/shop"]);
  expect(db.query("SELECT external_id FROM graph_entity WHERE type = 'repo'").all()).toEqual([
    { external_id: "github:acme/shop" },
  ]);
});

test("a repository a local folder is bound to stays", () => {
  const db = openMemoryIndexDatabase();
  const index = new LocalIndex(db);
  indexPr(db, "gitlab", "robin");
  const entity = (type: string, externalId: string, service: string) =>
    upsertGraphEntityNamespaced(db, {
      type,
      externalId,
      label: externalId,
      service,
      writer: "ownership",
      metadata: {},
    });
  const root = entity("workspace", "filesystem:/w", "filesystem");
  const repo = entity("repo", "gitlab:acme/shop", "gitlab");
  upsertGraphRelation(db, root, repo, "belongs_to", 1);

  index.removeConnectorIndexData("gitlab");
  expect(db.query("SELECT type FROM graph_entity ORDER BY type").all()).toEqual([
    { type: "repo" },
    { type: "workspace" },
  ]);
});

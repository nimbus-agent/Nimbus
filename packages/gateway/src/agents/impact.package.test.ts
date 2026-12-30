import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { syncDependencyGraph } from "../graph/graph-populator/code-sync.ts";
import { upsertGraphEntity, upsertGraphRelation } from "../graph/relationship-graph.ts";
import { runImpact } from "./impact.ts";
import { freshDb } from "./testing/impact.test-helpers.ts";

describe("impact of a package", () => {
  let db: Database;
  beforeEach(() => {
    db = freshDb();
  });

  /** What a filesystem sync records for one line of a root's package.json. */
  function uses(repoRoot: string, packageName: string, version: string): void {
    const title = `${packageName}@${version}`;
    const metadata = { repoRoot, packageName, version };
    const id = `filesystem:dep:${repoRoot}:${title}`;
    syncDependencyGraph(
      db,
      { id, service: "filesystem", type: "dependency", title, metadata } as never,
      1,
    );
  }
  function symbol(label: string): string {
    return upsertGraphEntity(db, {
      type: "symbol",
      externalId: label,
      label,
      service: "filesystem",
      metadata: {},
    });
  }
  async function dependents(subject: string): Promise<string[]> {
    const brief = await runImpact(
      { fileOrPrUrl: subject },
      { db, sessionId: "p", notify: () => {} },
    );
    return brief.affected.map((f) => f.affectedTitle).sort((a, b) => a.localeCompare(b));
  }

  test("lists every folder that uses the same version, whatever the order of the syncs", async () => {
    uses("/work/web", "lodash", "^4.17.21");
    uses("/work/api", "lodash", "^4.17.21");
    uses("/work/web", "lodash", "^4.17.21");
    expect(await dependents("lodash")).toHaveLength(2);
  });

  test("covers all versions, each folder once, and no other package", async () => {
    uses("/work/web", "lodash", "^4.17.21");
    uses("/work/web", "lodash", "^3.0.0");
    uses("/work/api", "lodash", "^3.0.0");
    uses("/work/app", "lodash", "^4.17.21");
    uses("/work/other", "lodash-es", "^4.0.0");
    expect(await dependents("lodash")).toHaveLength(3);
    expect(await dependents("lodash-es")).toHaveLength(1);
  });

  test("a function whose name contains the package's is not answered instead", async () => {
    const user = symbol("caller — src/b.ts");
    upsertGraphRelation(db, user, symbol("wrapLodash — src/a.ts"), "depends_on", 1);
    expect(await dependents("Lodash")).toEqual(["caller — src/b.ts"]);
    uses("/work/web", "Lodash", "1.0.0");
    const found = await dependents("Lodash");
    expect(found).toHaveLength(1);
    expect(found).not.toContain("caller — src/b.ts");
  });
});

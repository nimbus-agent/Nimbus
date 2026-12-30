import { describe, expect, test } from "bun:test";

import { ensureGraphEntity } from "../graph/relationship-graph.ts";
import { openMemoryIndexDatabase } from "../testing/bun-test-support.ts";
import {
  ITEM_SET_PREFIX_SQL,
  REPLACE_ITEM_SET_MAX_KEEP,
  REPLACE_ITEM_SET_TYPES,
  replaceItemSetRows,
} from "./item-set-store.ts";
import { upsertIndexedItem } from "./item-store.ts";

type Db = ReturnType<typeof openMemoryIndexDatabase>;

function seed(
  db: Db,
  service: string,
  type: string,
  externalId: string,
  metadata: Record<string, unknown> = {},
): void {
  upsertIndexedItem(db, {
    service,
    type,
    externalId,
    title: `title ${externalId}`,
    modifiedAt: 1,
    syncedAt: 1,
    bodyPreview: `preview ${externalId}`,
    metadata,
  });
}

function ids(db: Db, service: string, type: string): string[] {
  return (
    db
      .query("SELECT external_id FROM item WHERE service = ? AND type = ? ORDER BY external_id")
      .all(service, type) as { external_id: string }[]
  ).map((r) => r.external_id);
}

function withDb(fn: (db: Db) => void): void {
  const db = openMemoryIndexDatabase();
  try {
    fn(db);
  } finally {
    db.close();
  }
}

describe("replaceItemSetRows — keep set", () => {
  test("deletes rows not in keep, keeps the rest and returns the count", () => {
    withDb((db) => {
      seed(db, "outlook", "event", "e1");
      seed(db, "outlook", "event", "e2");
      seed(db, "outlook", "event", "e3");
      expect(replaceItemSetRows(db, "outlook", "event", ["e1", "e3"])).toBe(1);
      expect(ids(db, "outlook", "event")).toEqual(["e1", "e3"]);
    });
  });

  test("another type of the same service and another service's events are untouched", () => {
    withDb((db) => {
      seed(db, "outlook", "event", "e1");
      seed(db, "outlook", "email", "m1");
      seed(db, "google_calendar", "event", "a|1");
      seed(db, "apple", "event", "u1");
      expect(replaceItemSetRows(db, "outlook", "event", [])).toBe(1);
      expect(ids(db, "outlook", "email")).toEqual(["m1"]);
      expect(ids(db, "google_calendar", "event")).toEqual(["a|1"]);
      expect(ids(db, "apple", "event")).toEqual(["u1"]);
    });
  });

  test("an empty keep set without options deletes every row of the type; nothing to delete returns 0", () => {
    withDb((db) => {
      seed(db, "google_calendar", "event", "a|1");
      seed(db, "google_calendar", "event", "b|1");
      expect(replaceItemSetRows(db, "google_calendar", "event", [])).toBe(2);
      expect(replaceItemSetRows(db, "google_calendar", "event", [])).toBe(0);
    });
  });
});

describe("replaceItemSetRows — externalIdPrefix", () => {
  test("only ids starting with the prefix are candidates, and _ and % are not wildcards", () => {
    withDb((db) => {
      seed(db, "google_calendar", "event", "a_b|1");
      seed(db, "google_calendar", "event", "axb|1");
      seed(db, "google_calendar", "event", "a%b|1");
      seed(db, "google_calendar", "event", "other|1");
      expect(
        replaceItemSetRows(db, "google_calendar", "event", [], { externalIdPrefix: "a_b|" }),
      ).toBe(1);
      expect(ids(db, "google_calendar", "event")).toEqual(["a%b|1", "axb|1", "other|1"]);
      expect(
        replaceItemSetRows(db, "google_calendar", "event", [], { externalIdPrefix: "a%b|" }),
      ).toBe(1);
      expect(ids(db, "google_calendar", "event")).toEqual(["axb|1", "other|1"]);
    });
  });

  test("a prefix with a keep set removes only that calendar's rows that are not kept", () => {
    withDb((db) => {
      seed(db, "google_calendar", "event", "c1|a");
      seed(db, "google_calendar", "event", "c1|b");
      seed(db, "google_calendar", "event", "c2|a");
      expect(
        replaceItemSetRows(db, "google_calendar", "event", ["c1|a"], { externalIdPrefix: "c1|" }),
      ).toBe(1);
      expect(ids(db, "google_calendar", "event")).toEqual(["c1|a", "c2|a"]);
    });
  });

  test("a non-ASCII prefix (accented and astral) matches exactly in the SQL narrowing", () => {
    withDb((db) => {
      seed(db, "google_calendar", "event", "café|1");
      seed(db, "google_calendar", "event", "cafe|1");
      seed(db, "google_calendar", "event", "😀x|1");
      seed(db, "google_calendar", "event", "😀|1");
      expect(
        replaceItemSetRows(db, "google_calendar", "event", [], { externalIdPrefix: "café|" }),
      ).toBe(1);
      expect(
        replaceItemSetRows(db, "google_calendar", "event", [], { externalIdPrefix: "😀|" }),
      ).toBe(1);
      expect(ids(db, "google_calendar", "event")).toEqual(["cafe|1", "😀x|1"]);
    });
  });

  test("a prefix containing NUL still narrows exactly (SQLite's length() would stop at the NUL)", () => {
    withDb((db) => {
      seed(db, "google_calendar", "event", "a\0b|1");
      seed(db, "google_calendar", "event", "a\0c|1");
      seed(db, "google_calendar", "event", "a|1");
      expect(
        replaceItemSetRows(db, "google_calendar", "event", [], { externalIdPrefix: "a\0b|" }),
      ).toBe(1);
      expect(ids(db, "google_calendar", "event")).toEqual(["a\0c|1", "a|1"]);
    });
  });
});

describe("replaceItemSetRows — endBeforeMs", () => {
  test("only rows with a finite numeric end_ms below it are candidates", () => {
    withDb((db) => {
      seed(db, "outlook", "event", "old", { end_ms: 100 });
      seed(db, "outlook", "event", "edge", { end_ms: 200 });
      seed(db, "outlook", "event", "future", { end_ms: 900 });
      seed(db, "outlook", "event", "noend", {});
      seed(db, "outlook", "event", "stringend", { end_ms: "100" });
      seed(db, "outlook", "event", "nullend", { end_ms: null });
      expect(replaceItemSetRows(db, "outlook", "event", [], { endBeforeMs: 200 })).toBe(1);
      expect(ids(db, "outlook", "event")).toEqual([
        "edge",
        "future",
        "noend",
        "nullend",
        "stringend",
      ]);
    });
  });

  test("a kept old row survives; a corrupt metadata row is not a candidate and does not throw", () => {
    withDb((db) => {
      seed(db, "outlook", "event", "kept-old", { end_ms: 1 });
      seed(db, "outlook", "event", "gone-old", { end_ms: 2 });
      seed(db, "outlook", "event", "corrupt");
      seed(db, "outlook", "event", "array");
      db.run("UPDATE item SET metadata = ? WHERE external_id = 'corrupt'", ["{not json"]);
      db.run("UPDATE item SET metadata = ? WHERE external_id = 'array'", ["[1,2]"]);
      db.run("UPDATE item SET metadata = NULL WHERE external_id = 'array'");
      expect(replaceItemSetRows(db, "outlook", "event", ["kept-old"], { endBeforeMs: 50 })).toBe(1);
      expect(ids(db, "outlook", "event")).toEqual(["array", "corrupt", "kept-old"]);
    });
  });

  test("a metadata value that is JSON but not an object is not a candidate", () => {
    withDb((db) => {
      seed(db, "outlook", "event", "scalar");
      db.run("UPDATE item SET metadata = '5' WHERE external_id = 'scalar'");
      expect(replaceItemSetRows(db, "outlook", "event", [], { endBeforeMs: 50 })).toBe(0);
    });
  });
});

describe("replaceItemSetRows — the delete path is deleteItem's", () => {
  test("FTS, graph entities and the open-work snapshot follow the row", () => {
    withDb((db) => {
      seed(db, "outlook", "event", "gone");
      seed(db, "outlook", "event", "stay");
      ensureGraphEntity(db, { type: "pr", externalId: "outlook:gone", label: "x" });
      db.run(
        "INSERT INTO work_snapshot (service, relation, item_id, captured_at) VALUES ('jira','assigned','outlook:gone',1)",
      );
      expect(
        (
          db.query("SELECT COUNT(*) AS n FROM item_fts WHERE item_fts MATCH 'gone'").get() as {
            n: number;
          }
        ).n,
      ).toBeGreaterThan(0);
      replaceItemSetRows(db, "outlook", "event", ["stay"]);
      expect(
        (
          db.query("SELECT COUNT(*) AS n FROM item_fts WHERE item_fts MATCH 'gone'").get() as {
            n: number;
          }
        ).n,
      ).toBe(0);
      expect((db.query("SELECT COUNT(*) AS n FROM work_snapshot").get() as { n: number }).n).toBe(
        0,
      );
      expect(
        (
          db
            .query("SELECT COUNT(*) AS n FROM graph_entity WHERE external_id = 'outlook:gone'")
            .get() as {
            n: number;
          }
        ).n,
      ).toBe(0);
    });
  });

  test("one transaction: a delete that fails part-way leaves every row", () => {
    withDb((db) => {
      seed(db, "outlook", "event", "a");
      seed(db, "outlook", "event", "b");
      db.run(
        `CREATE TRIGGER poison BEFORE DELETE ON item WHEN OLD.external_id = 'b'
         BEGIN SELECT RAISE(ABORT, 'poisoned'); END`,
      );
      expect(() => replaceItemSetRows(db, "outlook", "event", [])).toThrow(/poisoned/);
      expect(ids(db, "outlook", "event")).toEqual(["a", "b"]);
    });
  });
});

describe("replaceItemSetRows — refusals", () => {
  test("a service with no allowlist entry, and a type outside it, throw named errors", () => {
    withDb((db) => {
      expect(() => replaceItemSetRows(db, "slack", "event", [])).toThrow(
        'replaceItemSet is not available to "slack"',
      );
      expect(() => replaceItemSetRows(db, "outlook", "email", [])).toThrow(
        'may not sweep "email" rows of "outlook"',
      );
    });
  });

  test("linear may sweep project rows only, never issue rows", () => {
    withDb((db) => {
      expect(replaceItemSetRows(db, "linear", "project", [])).toBe(0);
      expect(() => replaceItemSetRows(db, "linear", "issue", [])).toThrow(
        'may not sweep "issue" rows of "linear"',
      );
    });
  });

  test("an oversized keep set, a non-finite endBeforeMs and an empty prefix throw", () => {
    withDb((db) => {
      const huge = Array.from({ length: REPLACE_ITEM_SET_MAX_KEEP + 1 }, (_, i) => String(i));
      expect(() => replaceItemSetRows(db, "outlook", "event", huge)).toThrow(/at most/);
      expect(() =>
        replaceItemSetRows(db, "outlook", "event", [], { endBeforeMs: Number.NaN }),
      ).toThrow(/finite/);
      expect(() =>
        replaceItemSetRows(db, "outlook", "event", [], { externalIdPrefix: "" }),
      ).toThrow(/externalIdPrefix/);
    });
  });

  test("metadataIn narrows to rows whose metadata key is a listed string", () => {
    withDb((db) => {
      seed(db, "trivy", "finding", "a1", { repo_path: "/r/a" });
      seed(db, "trivy", "finding", "a2", { repo_path: "/r/a" });
      seed(db, "trivy", "finding", "b1", { repo_path: "/r/b" });
      seed(db, "trivy", "finding", "n1", {});
      seed(db, "trivy", "finding", "x1", { repo_path: 7 });
      const opts = { metadataIn: { key: "repo_path", values: ["/r/a"] } };
      expect(replaceItemSetRows(db, "trivy", "finding", ["a2"], opts)).toBe(1);
      expect(ids(db, "trivy", "finding")).toEqual(["a2", "b1", "n1", "x1"]);
    });
  });

  test("metadataNotIn narrows to rows whose metadata key is not a listed string (absent counts as unlisted)", () => {
    withDb((db) => {
      seed(db, "trivy", "finding", "a1", { repo_path: "/r/a" });
      seed(db, "trivy", "finding", "b1", { repo_path: "/r/b" });
      seed(db, "trivy", "finding", "n1", {});
      const opts = { metadataNotIn: { key: "repo_path", values: ["/r/a"] } };
      expect(replaceItemSetRows(db, "trivy", "finding", [], opts)).toBe(2);
      expect(ids(db, "trivy", "finding")).toEqual(["a1"]);
    });
  });

  test("a row with malformed metadata JSON is never a metadataIn candidate", () => {
    withDb((db) => {
      seed(db, "trivy", "finding", "a1", { repo_path: "/r/a" });
      db.run("UPDATE item SET metadata = '{bad' WHERE external_id = 'a1'");
      const opts = { metadataIn: { key: "repo_path", values: ["/r/a"] } };
      expect(replaceItemSetRows(db, "trivy", "finding", [], opts)).toBe(0);
    });
  });

  test("a row with malformed metadata JSON is never a metadataNotIn candidate (kept, no throw)", () => {
    withDb((db) => {
      seed(db, "trivy", "finding", "a1", { repo_path: "/r/a" });
      seed(db, "trivy", "finding", "b1", { repo_path: "/r/b" });
      db.run("UPDATE item SET metadata = '{bad' WHERE external_id = 'a1'");
      const opts = { metadataNotIn: { key: "repo_path", values: ["/r/keep"] } };
      expect(replaceItemSetRows(db, "trivy", "finding", [], opts)).toBe(1);
      expect(ids(db, "trivy", "finding")).toEqual(["a1"]);
    });
  });

  test("of a list of metadataIn matches every one must hold; an empty list is refused", () => {
    withDb((db) => {
      seed(db, "trivy", "finding", "both", { repo_path: "/r/a", status: "open" });
      seed(db, "trivy", "finding", "one", { repo_path: "/r/a", status: "fixed" });
      seed(db, "trivy", "finding", "other", { repo_path: "/r/b", status: "open" });
      const metadataIn = [
        { key: "repo_path", values: ["/r/a"] },
        { key: "status", values: ["open"] },
      ];
      expect(replaceItemSetRows(db, "trivy", "finding", [], { metadataIn })).toBe(1);
      expect(ids(db, "trivy", "finding")).toEqual(["one", "other"]);
      expect(() => replaceItemSetRows(db, "trivy", "finding", [], { metadataIn: [] })).toThrow(
        /empty list/,
      );
      expect(() =>
        replaceItemSetRows(db, "trivy", "finding", [], {
          metadataIn: [...metadataIn, { key: "", values: [] }],
        }),
      ).toThrow(/metadata key/);
    });
  });

  test("metadataNotIn with presentOnly keeps a row whose value is absent, empty or not a string", () => {
    withDb((db) => {
      seed(db, "trivy", "finding", "gone", { repo_path: "/r/b" });
      seed(db, "trivy", "finding", "listed", { repo_path: "/r/a" });
      seed(db, "trivy", "finding", "absent", {});
      seed(db, "trivy", "finding", "empty", { repo_path: "" });
      seed(db, "trivy", "finding", "nothing", { repo_path: null });
      const metadataNotIn = { key: "repo_path", values: ["/r/a"], presentOnly: true };
      expect(replaceItemSetRows(db, "trivy", "finding", [], { metadataNotIn })).toBe(1);
      expect(ids(db, "trivy", "finding")).toEqual(["absent", "empty", "listed", "nothing"]);
    });
  });

  test("the metadata options never reach another service's rows with the same metadata", () => {
    withDb((db) => {
      seed(db, "trivy", "finding", "t1", { repo_path: "/r/a" });
      seed(db, "snyk", "finding", "s1", { repo_path: "/r/a" });
      seed(db, "snyk", "finding", "s2", { repo_path: "/r/b" });
      expect(
        replaceItemSetRows(db, "trivy", "finding", [], {
          metadataIn: { key: "repo_path", values: ["/r/a"] },
        }),
      ).toBe(1);
      expect(
        replaceItemSetRows(db, "trivy", "finding", [], {
          metadataNotIn: { key: "repo_path", values: [] },
        }),
      ).toBe(0);
      expect(ids(db, "snyk", "finding")).toEqual(["s1", "s2"]);
    });
  });

  test("an empty metadata key or an oversized value list throws", () => {
    withDb((db) => {
      const huge = Array.from({ length: REPLACE_ITEM_SET_MAX_KEEP + 1 }, (_, i) => String(i));
      expect(() =>
        replaceItemSetRows(db, "trivy", "finding", [], { metadataIn: { key: "", values: [] } }),
      ).toThrow(/metadata key/);
      expect(() =>
        replaceItemSetRows(db, "trivy", "finding", [], {
          metadataNotIn: { key: "repo_path", values: huge },
        }),
      ).toThrow(/at most/);
    });
  });

  test("the allowlist names only the calendar services (event), the on-call sources (oncall_shift), the Linear project set, the Backstage catalog, the flag catalogs (S2b), Trivy's findings, the cluster's Deployments, filesystem code imports, SonarQube's open issues and hotspots, Security Hub's findings, and Azure DevOps tickets, pull requests, votes and builds", () => {
    expect(REPLACE_ITEM_SET_TYPES).toEqual({
      google_calendar: ["event"],
      outlook: ["event"],
      pagerduty: ["oncall_shift"],
      jira: ["oncall_shift"],
      vantage: ["cost_recommendation"],
      linear: ["project"],
      backstage: ["catalog_entity"],
      launchdarkly: ["segment", "experiment"],
      flagsmith: ["environment", "segment"],
      statsig: ["feature_flag", "experiment"],
      trivy: ["finding"],
      kubernetes: ["k8s_workload"],
      filesystem: ["code_import", "code_symbol"],
      sonarqube: ["code_issue", "security_hotspot"],
      azure_devops: ["issue", "pr", "reviewer_state", "ci_run"],
      securityhub: ["finding"],
    });
  });
});

describe("replaceItemSetRows — prefix seek", () => {
  test("a prefix sweep takes every row under the prefix and none beside it", () => {
    withDb((db) => {
      const under = ["sym:a:", "sym:a:%", "sym:a:_x", "sym:a:z", "sym:a:é", "sym:a:😀"];
      const beside = ["sym:a", "sym:a9", "sym:a;", "sym:A:x", "sym:b:x"];
      for (const id of [...under, ...beside]) seed(db, "filesystem", "code_symbol", id);
      seed(db, "filesystem", "code_import", "sym:a:import");
      const deleted = replaceItemSetRows(db, "filesystem", "code_symbol", [], {
        externalIdPrefix: "sym:a:",
      });
      expect(deleted).toBe(under.length);
      expect(ids(db, "filesystem", "code_symbol")).toEqual([...beside].sort());
      expect(ids(db, "filesystem", "code_import")).toEqual(["sym:a:import"]);
    });
  });

  test("the prefix query seeks by external_id instead of reading every row of the type", () => {
    withDb((db) => {
      const plan = db
        .query(`EXPLAIN QUERY PLAN ${ITEM_SET_PREFIX_SQL}`)
        .all("filesystem", "code_symbol", "sym:a:") as { detail: string }[];
      expect(plan.map((p) => p.detail).join("\n")).toContain(
        "(service=? AND external_id>? AND external_id<?)",
      );
    });
  });
});

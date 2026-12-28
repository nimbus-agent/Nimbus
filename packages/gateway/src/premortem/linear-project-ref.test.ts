import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { dbRun } from "../db/write.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { resolveLinearProject } from "./linear-project-ref.ts";

const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
});

type Project = { uuid: string; name: string; url?: string; slug?: string };

function dbWith(projects: readonly Project[]): Database {
  const d = openMigratedMemoryDb();
  dbs.push(d);
  for (const p of projects) {
    dbRun(
      d,
      `INSERT INTO item (id, service, type, external_id, title, url, modified_at, author_id, metadata, synced_at)
       VALUES (?, 'linear', 'project', ?, ?, ?, 0, NULL, ?, 0)`,
      [
        `linear:${p.uuid}`,
        p.uuid,
        p.name,
        p.url ?? null,
        p.slug === undefined ? "{}" : JSON.stringify({ slug_id: p.slug }),
      ],
    );
  }
  return d;
}

const found = (d: Database, key: string): string =>
  resolveLinearProject(d, `linear:${key}`, key).externalId;

describe("resolveLinearProject", () => {
  test("a URL resolves by its slug, or by the stored URL when the slug is unknown", () => {
    const d = dbWith([
      { uuid: "u1", name: "Payments", slug: "abc123" },
      { uuid: "u2", name: "Search", url: "https://linear.app/o/view/search/" },
    ]);
    expect(found(d, "https://linear.app/o/project/payments-ABC123")).toBe("u1");
    expect(found(d, "https://linear.app/o/project/abc123")).toBe("u1");
    expect(found(d, "https://linear.app/o/view/search")).toBe("u2");
  });

  test("text that only looks like a URL falls through to the name", () => {
    const d = dbWith([{ uuid: "u1", name: "http://[" }]);
    expect(found(d, "http://[")).toBe("u1");
  });

  test("a project with no slug is shown by its name", () => {
    const d = dbWith([{ uuid: "u1", name: "Search" }]);
    const out = resolveLinearProject(d, "linear:search", " search ");
    expect([out.displayKey, out.slugId]).toEqual(["Search", null]);
  });

  test("an ambiguous name lists at most five candidates, cleaned of control characters", () => {
    const d = dbWith(
      Array.from({ length: 6 }, (_, i) => ({ uuid: `u${String(i)}`, name: "Ops\u0007" })),
    );
    expect(() => found(d, "Ops\u0007")).toThrow(
      "matches 6 indexed Linear projects (Ops, Ops, Ops, Ops, Ops, ...)",
    );
  });

  test("an empty key, an empty index and an unknown name each fail by name", () => {
    expect(() => found(dbWith([]), " ")).toThrow("names no Linear project");
    expect(() => found(dbWith([]), "x")).toThrow("no Linear projects are indexed");
    expect(() => found(dbWith([{ uuid: "u1", name: "A" }]), "B")).toThrow(
      "was not found among 1 indexed Linear projects",
    );
  });
});

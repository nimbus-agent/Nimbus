import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  NAME_SEARCH_LIMITS,
  type NameSearchOutcome,
  type NameSearchRequest,
  type SearchRoot,
  searchFileNames,
} from "./name-search.ts";

let base: string;
let root: string;
let outside: string;

function put(dir: string, rel: string, ageDays = 0): string {
  const path = join(dir, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "x");
  const at = new Date(Date.UTC(2026, 0, 20 - ageDays));
  utimesSync(path, at, at);
  return path;
}

function link(target: string, path: string): void {
  // A junction needs no privilege on Windows; elsewhere the type is ignored.
  symlinkSync(target, path, "junction");
}

const folders = (): SearchRoot[] => [{ path: root, exclude: ["node_modules"] }];

async function search(
  pattern: string,
  over: Partial<NameSearchRequest> = {},
): Promise<NameSearchOutcome> {
  return searchFileNames({ roots: folders(), pattern, ...over });
}

function names(outcome: NameSearchOutcome): string[] {
  if (outcome.kind !== "searched") throw new Error(`not searched: ${outcome.kind}`);
  return outcome.files.map((f) => basename(f.path));
}

const limitsOf = (o: NameSearchOutcome): readonly string[] =>
  o.kind === "searched" ? o.limits : [];

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "nimbus-name-search-"));
  root = join(base, "root");
  outside = join(base, "outside");
  mkdirSync(root);
  mkdirSync(outside);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
});

describe("searchFileNames", () => {
  test("lists matching files newest first, never folders", async () => {
    put(root, "old-report.md", 5);
    put(root, "report/new-report.md", 1);
    put(root, "a/b/mid-report.txt", 3);
    put(root, "other.md");
    const out = await search("report");
    expect(names(out)).toEqual(["new-report.md", "mid-report.txt", "old-report.md"]);
    expect(limitsOf(out)).toEqual([]);
  });

  test("skips the folder's excluded names", async () => {
    put(root, "node_modules/dep/report.md");
    put(root, "src/report.md");
    const out = await search("report");
    expect(names(out)).toEqual(["report.md"]);
    expect(out.kind === "searched" && out.files[0]?.path).toBe(join(root, "src", "report.md"));
  });

  test("no folder set", async () => {
    expect(await search("report", { roots: [] })).toEqual({ kind: "no_roots" });
  });

  test("a link below a folder is not followed", async () => {
    put(outside, "secret-report.md");
    link(outside, join(root, "shortcut"));
    expect(names(await search("report"))).toEqual([]);
  });

  test("a named folder inside is searched alone, relative or absolute", async () => {
    put(root, "a/one-report.md");
    put(root, "b/two-report.md");
    expect(names(await search("report", { under: "a" }))).toEqual(["one-report.md"]);
    expect(names(await search("report", { under: join(root, "b") }))).toEqual(["two-report.md"]);
  });

  test("a named folder outside every folder is refused, naming what can be searched", async () => {
    put(outside, "report.md");
    for (const under of [outside, "..", join(root, "..", "outside"), join(root, "absent")]) {
      expect(await search("report", { under })).toEqual({ kind: "outside", folders: [root] });
    }
  });

  test("a link as the starting path cannot lead out", async () => {
    put(outside, "report.md");
    link(outside, join(root, "shortcut"));
    expect((await search("report", { under: "shortcut" })).kind).toBe("outside");
    expect((await search("report", { under: join(root, "shortcut") })).kind).toBe("outside");
  });

  test("a link as the starting path that stays inside is searched", async () => {
    put(root, "real/report.md");
    link(join(root, "real"), join(root, "shortcut"));
    expect(names(await search("report", { under: "shortcut" }))).toEqual(["report.md"]);
  });

  test("an excluded folder named in the question stays excluded", async () => {
    put(root, "node_modules/report.md");
    expect(names(await search("report", { under: "node_modules" }))).toEqual([]);
  });

  test("overlapping folders list a file once", async () => {
    put(root, "a/report.md");
    const roots = [...folders(), { path: join(root, "a"), exclude: [] }];
    expect(names(await search("report", { roots }))).toEqual(["report.md"]);
  });

  test("a missing folder is passed over", async () => {
    put(root, "report.md");
    const roots = [{ path: join(base, "gone"), exclude: [] }, ...folders()];
    expect(names(await search("report", { roots }))).toEqual(["report.md"]);
  });

  test("the results limit is said only when there are more", async () => {
    for (const n of [1, 2, 3]) put(root, `report-${n}.md`);
    const three = await search("report", { limits: { ...NAME_SEARCH_LIMITS, results: 3 } });
    expect(limitsOf(three)).toEqual([]);
    const two = await search("report", { limits: { ...NAME_SEARCH_LIMITS, results: 2 } });
    expect(names(two)).toHaveLength(2);
    expect(limitsOf(two)).toEqual(["results"]);
  });

  test("the entries limit", async () => {
    for (const n of [1, 2, 3]) put(root, `report-${n}.md`);
    const out = await search("report", { limits: { ...NAME_SEARCH_LIMITS, entries: 2 } });
    expect(names(out)).toHaveLength(2);
    expect(limitsOf(out)).toEqual(["entries"]);
  });

  test("the depth limit, with the shallower files kept", async () => {
    put(root, "report-top.md");
    put(root, "a/b/report-deep.md");
    const out = await search("report", { limits: { ...NAME_SEARCH_LIMITS, depth: 2 } });
    expect(names(out)).toEqual(["report-top.md"]);
    expect(limitsOf(out)).toEqual(["depth"]);
  });

  test("the time limit", async () => {
    put(root, "report.md");
    let clock = 0;
    const out = await search("report", {
      now: () => {
        clock += 10_000;
        return clock;
      },
    });
    expect(names(out)).toEqual([]);
    expect(limitsOf(out)).toEqual(["time"]);
  });

  test("a folder that does not answer ends at the time limit, never as outside", async () => {
    const realPath = (): Promise<string> => new Promise(() => {});
    const limits = { ...NAME_SEARCH_LIMITS, millis: 20 };
    for (const over of [{}, { under: "a" }]) {
      const out = await search("report", { limits, realPath, ...over });
      expect(names(out)).toEqual([]);
      expect(limitsOf(out)).toEqual(["time"]);
    }
  });

  test("a cancel ends the wait for a folder that does not answer", async () => {
    const controller = new AbortController();
    const realPath = (): Promise<string> => {
      controller.abort();
      return new Promise(() => {});
    };
    const out = await search("report", { signal: controller.signal, realPath });
    expect(out).toEqual({ kind: "searched", files: [], limits: [] });
  });

  test("a search cancelled before it starts touches no folder", async () => {
    const touched: string[] = [];
    const realPath = async (p: string): Promise<string> => {
      touched.push(p);
      return p;
    };
    await search("report", { signal: AbortSignal.abort(), realPath });
    expect(touched).toEqual([]);
  });

  test("a cancelled search stops and reports no limit", async () => {
    put(root, "report.md");
    const controller = new AbortController();
    controller.abort();
    const out = await search("report", { signal: controller.signal });
    expect(names(out)).toEqual([]);
    expect(limitsOf(out)).toEqual([]);
  });
});

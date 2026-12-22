import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import platformPath, { join } from "node:path";
import { ensureGraphEntity } from "../../graph/relationship-graph.ts";
import { upsertIndexedItem } from "../../index/item-store.ts";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import { dirExternalId, fileExternalId } from "../../ownership/ownership-pass.ts";
import { BUILTIN_SOURCE_MAPPING } from "../../sources/source-mapping.ts";
import { isWithin, type TourScope } from "./tour-scope.ts";
import { TOUR_SELECTORS, type TourSelectorCtx } from "./tour-selectors.ts";

// `tour.plan({ root })` narrows the two folder steps. The seeding goes through the production
// writers, as `tour-selectors.test.ts` does.

let db: Database;
beforeEach(() => {
  db = openMigratedMemoryDb();
});
afterEach(() => {
  db.close();
});

const ctx = (over: Partial<TourSelectorCtx>): TourSelectorCtx => ({
  db,
  nowMs: 1_800_000_000_000,
  fsRoots: [],
  ownershipRoots: [],
  decisionsMinConfidence: 0,
  mapping: BUILTIN_SOURCE_MAPPING,
  resolveSelf: async () => null,
  ...over,
});

const scopeAt = (folder: string, whyRoots: TourScope["whyRoots"] = []): TourScope => ({
  root: folder,
  whyRoots,
  within: (p) => isWithin(folder, p, platformPath),
});

function seedSymbol(repoRoot: string, file: string, name: string, line: number): void {
  upsertIndexedItem(db, {
    service: "filesystem",
    type: "code_symbol",
    externalId: `${file}:${name}`,
    title: `${name} (function)`,
    modifiedAt: 0,
    authorId: null,
    metadata: { file, name, kind: "function", repoRoot, excerptStartLine: line },
    syncedAt: 0,
  });
}

function fileNode(root: string, rel: string): void {
  ensureGraphEntity(db, {
    type: "source_file",
    externalId: fileExternalId(root, rel),
    label: rel,
    service: "filesystem",
  });
}
function dirNode(root: string, rel: string): void {
  ensureGraphEntity(db, {
    type: "directory",
    externalId: dirExternalId(root, rel),
    label: rel === "" ? root : rel,
    service: "filesystem",
  });
}

describe("why, scoped", () => {
  const root = join("/", "mono");

  test("only a symbol under the requested folder is chosen", async () => {
    // The shorter label would win unscoped; the scope must exclude it.
    seedSymbol(root, "other/a.ts", "a", 3);
    seedSymbol(root, "pkg/gw/server.ts", "serveAll", 9);
    const out = await TOUR_SELECTORS.why(
      ctx({ fsRoots: [root], scope: scopeAt(join(root, "pkg"), [{ root, under: "pkg" }]) }),
    );
    expect(out).toEqual({
      ok: {
        title: "Why this code exists",
        args: [join(root, "pkg/gw/server.ts"), "--line", "9"],
        reason: "symbol `serveAll`",
      },
    });
  });

  test("a sibling folder sharing the prefix does not count (pkg vs pkg-old)", async () => {
    seedSymbol(root, "pkg-old/x.ts", "x", 1);
    const out = await TOUR_SELECTORS.why(
      ctx({ fsRoots: [root], scope: scopeAt(join(root, "pkg"), [{ root, under: "pkg" }]) }),
    );
    expect(out).toEqual({ skip: "no indexed symbols under the requested folder" });
  });

  test("with caseFold, a folder named in another case still matches (ASCII only)", async () => {
    seedSymbol(root, "Pkg/a.ts", "inPkg", 2);
    const out = await TOUR_SELECTORS.why(
      ctx({
        fsRoots: [root],
        scope: { ...scopeAt(join(root, "pkg"), [{ root, under: "pkg" }]), caseFold: true },
      }),
    );
    expect(out).toMatchObject({ ok: { reason: "symbol `inPkg`" } });
  });
});

describe("owners, scoped", () => {
  const root = join("/", "mono");
  const pkg = join(root, "pkg");

  test("ranks only inside the folder, and never picks the folder itself", async () => {
    dirNode(root, "");
    dirNode(root, "pkg");
    dirNode(root, "pkg/api");
    dirNode(root, "pkg/web");
    dirNode(root, "docs");
    fileNode(root, "pkg/api/a.ts");
    fileNode(root, "pkg/web/b.ts");
    fileNode(root, "pkg/web/c.ts");
    for (const n of ["1", "2", "3", "4"]) fileNode(root, `docs/${n}.md`);
    const out = await TOUR_SELECTORS.owners(ctx({ ownershipRoots: [root], scope: scopeAt(pkg) }));
    expect(out).toEqual({
      ok: {
        title: "Who owns this code",
        args: [join(root, "pkg/web")],
        reason: "2 files under ownership",
      },
    });
  });

  test("nothing under the folder says so, not that the pass never ran", async () => {
    dirNode(root, "docs");
    fileNode(root, "docs/1.md");
    const out = await TOUR_SELECTORS.owners(ctx({ ownershipRoots: [root], scope: scopeAt(pkg) }));
    expect(out).toEqual({ skip: "no ownership data under the requested folder" });
  });

  test("a folder outside every git-aware root says that, not that none is configured", async () => {
    const out = await TOUR_SELECTORS.owners(ctx({ ownershipRoots: [], scope: scopeAt(pkg) }));
    expect(out).toEqual({ skip: "the requested folder is not under a git-aware root" });
  });
});

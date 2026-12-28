import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openMigratedMemoryDb } from "../../index/migrated-db-template.ts";
import { syncSymbol } from "../testing/teammate.test-helpers.ts";
import { type AskedFile, mentionsFile, resolveAskedFile } from "./asked-file.ts";

let db: Database;

beforeEach(() => {
  db = openMigratedMemoryDb();
});

afterEach(() => db.close());

function labelOf(file: AskedFile): string | undefined {
  const row = db.query("SELECT label FROM graph_entity WHERE id = ?").get(file.entityId) as {
    label: string;
  } | null;
  return row?.label;
}

/** Whether a teammate's item with this title names the file that `typed` means. */
function names(typed: string, title: string): boolean {
  return mentionsFile({ title, snippet: "" }, resolveAskedFile(db, typed));
}

describe("resolveAskedFile", () => {
  test.each([
    "src/auth/session.ts",
    "./src/auth/session.ts",
    "../auth/session.ts",
    "session.ts",
    "/work/web/src/auth/session.ts",
    "web/src/auth/session.ts",
    String.raw`src\auth\session.ts`,
    "SRC/Auth/Session.ts",
    "src/auth/session.ts:42",
    "src/auth/session.ts:42:7",
    "openSession — src/auth/session.ts",
  ])("%s is the indexed file", (typed) => {
    syncSymbol(db, "src/auth/session.ts", "openSession");
    syncSymbol(db, "src/billing/invoice.ts", "send");
    const file = resolveAskedFile(db, typed);
    expect(labelOf(file)).toBe("src/auth/session.ts");
    expect(file).toMatchObject({ name: "session.ts", folders: ["auth", "src"], rootName: "web" });
  });

  test("a Windows path is the indexed file", () => {
    syncSymbol(db, "src/auth/session.ts", "openSession", String.raw`C:\work\web`);
    const file = resolveAskedFile(db, String.raw`C:\Work\web\src\auth\session.ts`);
    expect(labelOf(file)).toBe("src/auth/session.ts");
    expect(file.rootName).toBe("web");
  });

  test("a file of the same name nearer the top is not the one that was asked for", () => {
    syncSymbol(db, "index.ts", "main");
    expect(resolveAskedFile(db, "src/auth/index.ts")).toEqual({
      entityId: null,
      name: "index.ts",
      folders: ["auth", "src"],
      rootName: null,
    });
    syncSymbol(db, "src/auth/index.ts", "signIn");
    expect(labelOf(resolveAskedFile(db, "src/auth/index.ts"))).toBe("src/auth/index.ts");
  });

  test("when several indexed files fit, only what was typed is known", () => {
    syncSymbol(db, "src/auth/index.ts", "a");
    syncSymbol(db, "src/billing/index.ts", "b");
    expect(resolveAskedFile(db, "index.ts")).toMatchObject({ folders: [], rootName: null });
    const narrowed = resolveAskedFile(db, "billing/index.ts");
    expect(labelOf(narrowed)).toBe("src/billing/index.ts");
    expect(narrowed).toMatchObject({ folders: ["billing", "src"], rootName: "web" });
  });

  test("the same file indexed from two folders is one file, whose top folder is not known", () => {
    syncSymbol(db, "src/auth/session.ts", "openSession");
    syncSymbol(db, "src/auth/session.ts", "openSession", "/work/web-2");
    expect(resolveAskedFile(db, "session.ts")).toMatchObject({
      folders: ["auth", "src"],
      rootName: null,
    });
  });

  test("an underscore or a percent sign in a name stands for itself", () => {
    syncSymbol(db, "src/aXb.ts", "a");
    expect(resolveAskedFile(db, "src/a_b.ts").entityId).toBeNull();
    expect(resolveAskedFile(db, "src/a%.ts").entityId).toBeNull();
    syncSymbol(db, "src/a_b.ts", "b");
    expect(labelOf(resolveAskedFile(db, "a_b.ts"))).toBe("src/a_b.ts");
  });

  test("a path that names no file is named by nothing", () => {
    const nothing = resolveAskedFile(db, "/");
    expect(nothing).toEqual({ entityId: null, name: "", folders: [], rootName: null });
    expect(mentionsFile({ title: "Any title", snippet: "" }, nothing)).toBe(false);
  });
});

describe("mentionsFile, for src/auth/session.ts indexed from the folder web", () => {
  beforeEach(() => syncSymbol(db, "src/auth/session.ts", "openSession"));

  test.each([
    "Fix the race in session.ts",
    "Fix the race in Session.ts",
    "session.ts: close the socket last",
    "Fix session.ts.",
    "Fix `session.ts` (again)",
    "Rename session.tsx to session.ts",
    "修复session.ts的问题",
    "תיקון ב-session.ts",
    "auth/session.ts",
    "Fix ../auth/session.ts",
    "Fix .../auth/session.ts",
    "Fix …/auth/session.ts",
    "import from '@/auth/session.ts'",
    "src/auth/session.ts:42",
    "See packages/web/src/auth/session.ts",
    String.raw`Touch .\src\auth\session.ts`,
    "at open (/app/src/auth/session.ts:42:7)",
    String.raw`in C:\Users\bob\acme\src\auth\session.ts`,
    "[here](https://github.com/acme/site/blob/main/src/auth/session.ts#L3)",
    "diff --git a/src/auth/session.ts b/src/auth/session.ts",
    "Split src/billing/session.ts and src/auth/session.ts",
    // Above the indexed folder a whole path may differ: another machine, or a server.
    String.raw`in C:\Users\Bob Smith\acme\src\auth\session.ts`,
    "at ~/work/acme/src/auth/session.ts:42",
    "at http://localhost:3000/src/auth/session.ts:42:7",
    "at webpack:///./src/auth/session.ts",
    "https://gitlab.com/acme/site/-/blob/main/src/auth/session.ts",
    "https://github.com/acme/site/blob/dev/bob/fix/src/auth/session.ts",
    "https://github.com/acme/site/blob/0123abc/src/auth/session.ts",
    "https://bitbucket.org/acme/site/src/main/src/auth/session.ts",
    "https://raw.githubusercontent.com/acme/site/main/src/auth/session.ts",
    // Markdown's italics.
    "Fix _session.ts_",
    "Fix _src/auth/session.ts_.",
  ])("%s", (text) => {
    const file = resolveAskedFile(db, "session.ts");
    expect(mentionsFile({ title: text, snippet: "" }, file)).toBe(true);
    expect(mentionsFile({ title: "", snippet: text }, file)).toBe(true);
  });

  test.each([
    "Session handling",
    "Fix mysession.ts",
    "Fix user-session.ts",
    "Fix user_session.ts",
    "Fix user.session.ts",
    "Fix session.tsx",
    "Update session.ts.snap",
    "Delete session.ts-old",
    "Fix billing/session.ts",
    "Fix src/billing/session.ts",
    "at open (/app/src/billing/session.ts:42:7)",
    "diff --git a/session.ts b/session.ts",
    "[here](https://github.com/acme/web/blob/main/src/billing/session.ts)",
    "Fix mysrc/auth/session.ts",
    "Fix packages/api/src/auth/session.ts",
    "Fix ./packages/api/src/auth/session.ts",
    "Fix ../api/src/auth/session.ts",
    "import from '@/api/src/auth/session.ts'",
    "diff --git a/packages/api/src/auth/session.ts b/packages/api/src/auth/session.ts",
    "[here](https://github.com/acme/web/blob/main/packages/api/src/auth/session.ts)",
    "https://bitbucket.org/acme/web/src/main/packages/api/src/auth/session.ts",
    "Fixes https://github.com/acme/web/issues/12: packages/api/src/auth/session.ts",
    "As https://github.com/acme/web/blob/dev/bob/fix/a.ts and packages/api/src/auth/session.ts",
    "Broken since /login, see packages/api/src/auth/session.ts",
    "Fix packages/blob/api/src/auth/session.ts",
    "Fix _session.ts",
    // Not known: `Projects/acme/...` may as well be a path of its own, as `packages/api/...` is above.
    "in /Users/bob/My Projects/acme/src/auth/session.ts",
    "",
  ])("not: %s", (text) => {
    const file = resolveAskedFile(db, "session.ts");
    expect(mentionsFile({ title: text, snippet: text }, file)).toBe(false);
  });
});

describe("mentionsFile", () => {
  test("a file asked for by its name alone, and not indexed, is any file of that name", () => {
    expect(names("session.ts", "Fix src/billing/session.ts")).toBe(true);
    expect(names("session.ts", "Fix my-session.ts")).toBe(false);
  });

  describe("a file at the top of its folder", () => {
    beforeEach(() => syncSymbol(db, "README.md", "x"));

    test.each([
      "Update README.md",
      "Update the readme.md",
      "Update ./README.md",
      "Update web/README.md",
      "Update /home/bob/web/README.md",
      "diff --git a/README.md b/README.md",
      "See https://github.com/acme/site/blob/main/README.md",
      "See https://bitbucket.org/acme/site/src/main/README.md",
    ])("%s", (title) => expect(names("README.md", title)).toBe(true));

    test.each([
      "Update docs/README.md",
      "Update ./docs/README.md",
      "Update ../docs/README.md",
      "Update /srv/docs/README.md",
      "Update /home/bob/acme/README.md",
      "diff --git a/docs/README.md b/docs/README.md",
      "See https://github.com/acme/web/blob/main/docs/README.md",
    ])("not: %s", (title) => expect(names("README.md", title)).toBe(false));
  });

  test.each([
    ["app/users/[id]/page.tsx", "Fix app/users/[id]/page.tsx", true],
    ["app/users/[id]/page.tsx", "Fix [id]/page.tsx", true],
    ["app/users/[id]/page.tsx", "Fix app/orders/[slug]/page.tsx", false],
    ["app/users/[id]/edit/page.tsx", "Fix app/orders/[id]/edit/page.tsx", false],
    ["app/(shop)/page.tsx", "Fix app/(shop)/page.tsx", true],
    ["app/(shop)/page.tsx", "Fix app/(admin)/page.tsx", false],
    ["My Docs/x.ts", "Fix My Docs/x.ts", true],
    ["app/__init__.py", "Fix __init__.py", true],
    ["app/__init__.py", "Fix app/__init__.py", true],
    ["app/my_module.py", "Fix _my_module.py_", true],
    ["app/_utils.py", "_utils.py: rename id_ to user_id", true],
    ["styles/_mixins.scss", "Fix _mixins.scss and _variables.scss", true],
    ["src/routes/+page.svelte", "Fix routes/+page.svelte", true],
    ["src/[id].tsx", "Fix src/[id].tsx", true],
  ])("%s, in: %s", (typed, title, named) => {
    expect(names(typed, title)).toBe(named);
  });

  test.each([
    // An ordinary word: only with one of its folders in front of it.
    ["scripts/build", "Build fails on macOS", false],
    ["scripts/build", "The build fails", false],
    ["scripts/build", "Fix scripts/build on macOS", true],
    // A folder: whatever lies in it.
    ["src/auth", "Fix src/auth/session.ts", true],
    ["src/auth/", "Fix the auth flow", false],
    // A capital letter tells a file from the word.
    ["Dockerfile", "Pin the image in Dockerfile", true],
    ["LICENSE", "Renew the license", false],
  ])("a name without a dot: %s, in: %s", (typed, title, named) => {
    expect(names(typed, title)).toBe(named);
  });

  test("a long text of near misses is read quickly", () => {
    const file = resolveAskedFile(db, `${"a/".repeat(1000)}b.ts`);
    const start = performance.now();
    mentionsFile({ title: "a/b.ts ".repeat(200_000), snippet: "-".repeat(1_000_000) }, file);
    mentionsFile({ title: " _a".repeat(200_000), snippet: "_".repeat(1_000_000) }, file);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

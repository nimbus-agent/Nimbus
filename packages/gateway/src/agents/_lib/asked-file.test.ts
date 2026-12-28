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

describe("resolveAskedFile", () => {
  test.each([
    "src/auth/session.ts",
    "./src/auth/session.ts",
    "../auth/session.ts",
    "session.ts",
    "/work/web/src/auth/session.ts",
    String.raw`C:\work\web\src\auth\session.ts`,
    "SRC/Auth/Session.ts",
    "openSession — src/auth/session.ts",
  ])("%s is the indexed file", (typed) => {
    syncSymbol(db, "src/auth/session.ts", "openSession");
    syncSymbol(db, "src/billing/invoice.ts", "send");
    const file = resolveAskedFile(db, typed);
    expect(labelOf(file)).toBe("src/auth/session.ts");
    expect(file).toMatchObject({ name: "session.ts", path: "src/auth/session.ts" });
  });

  test("when several indexed files fit, the path stays as it was typed", () => {
    syncSymbol(db, "src/auth/index.ts", "a");
    syncSymbol(db, "src/billing/index.ts", "b");
    expect(resolveAskedFile(db, "index.ts")).toMatchObject({ name: "index.ts", path: "index.ts" });
    const narrowed = resolveAskedFile(db, "billing/index.ts");
    expect(labelOf(narrowed)).toBe("src/billing/index.ts");
    expect(narrowed.path).toBe("src/billing/index.ts");
  });

  test("a file no indexed code has keeps the typed path and has no node", () => {
    syncSymbol(db, "src/auth/session.ts", "openSession");
    expect(resolveAskedFile(db, "./src/billing/session.ts")).toEqual({
      entityId: null,
      name: "session.ts",
      path: "src/billing/session.ts",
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
    expect(nothing).toEqual({ entityId: null, name: "", path: "" });
    expect(mentionsFile({ title: "Any title", snippet: "" }, nothing)).toBe(false);
  });
});

describe("mentionsFile", () => {
  const SESSION: AskedFile = { entityId: null, name: "session.ts", path: "src/auth/session.ts" };

  test.each([
    "Fix the race in session.ts",
    "session.ts: close the socket last",
    "Fix session.ts.",
    "Fix `session.ts` (again)",
    "Rename session.tsx to session.ts",
    "auth/session.ts",
    "src/auth/session.ts:42",
    "See packages/web/src/auth/session.ts",
    String.raw`Touch .\src\auth\session.ts`,
    "[here](https://github.com/acme/web/blob/main/src/auth/session.ts#L3)",
    "diff --git a/src/auth/session.ts b/src/auth/session.ts",
    "Split src/billing/session.ts and src/auth/session.ts",
  ])("%s", (text) => {
    expect(mentionsFile({ title: text, snippet: "" }, SESSION)).toBe(true);
    expect(mentionsFile({ title: "", snippet: text }, SESSION)).toBe(true);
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
    "Fix mysrc/auth/session.ts",
    "",
  ])("not: %s", (text) => {
    expect(mentionsFile({ title: text, snippet: text }, SESSION)).toBe(false);
  });

  test("a file asked for by its name alone is any file of that name", () => {
    const bare: AskedFile = { entityId: null, name: "session.ts", path: "session.ts" };
    expect(mentionsFile({ title: "Fix src/billing/session.ts", snippet: "" }, bare)).toBe(true);
    expect(mentionsFile({ title: "Fix my-session.ts", snippet: "" }, bare)).toBe(false);
  });

  test("a folder in brackets does not hide the file", () => {
    const page: AskedFile = { entityId: null, name: "page.tsx", path: "app/[id]/page.tsx" };
    expect(mentionsFile({ title: "Fix app/[id]/page.tsx", snippet: "" }, page)).toBe(true);
  });
});

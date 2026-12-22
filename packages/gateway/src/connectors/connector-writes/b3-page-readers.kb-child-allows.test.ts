import { describe, expect, test } from "bun:test";
import { confluenceKbChildAllowed, notionKbChildAllowed } from "./knowledge.ts";
import { mcp } from "./testing/b3-page-readers.test-helpers.ts";

describe("the KB-child allows functions over the MCP reply shape (OR-B3-3, R11)", () => {
  const KB = {
    notion: { databaseId: "0123abcd-0123-abcd-0123-abcd0123abcd" },
    confluence: { spaceKey: "KB", parentPageId: "4242" },
  };
  const page = (parent: unknown) => mcp({ page: { parent }, blockChildren: { results: [] } });
  const conf = (o: Record<string, unknown>) => mcp({ title: "t", ...o });

  test("Notion: true only for a parent proven outside the KB database", () => {
    const cases: ReadonlyArray<readonly [unknown, boolean]> = [
      [page({ type: "page_id", page_id: "p" }), true],
      [page({ type: "block_id", block_id: "b" }), true],
      [page({ type: "workspace", workspace: true }), true],
      [page({ type: "database_id", database_id: "ffffffffffffffffffffffffffffffff" }), true],
      [page({ type: "database_id", database_id: "0123ABCD0123ABCD0123ABCD0123ABCD" }), false],
      [page({ type: "database_id", database_id: 7 }), false],
      // A newer Notion API reports a page in a database this way: refused (an allowlist).
      [page({ type: "data_source_id", data_source_id: "ffffffffffffffffffffffffffffffff" }), false],
      [page({ type: "something_new" }), false],
      [page({ page_id: "p" }), false],
      [page(null), false],
      [page([]), false],
      [mcp({ page: null }), false],
      [mcp({}), false],
      [{ ...page({ type: "page_id" }), isError: true }, false],
      ["junk", false],
      // A bare object (no `content`) is read as is, like every selector.
      [{ page: { parent: { type: "page_id" } } }, true],
    ];
    for (const [reply, want] of cases) {
      expect(notionKbChildAllowed(reply, KB), JSON.stringify(reply)).toBe(want);
    }
  });

  test("an unreadable [tribal] config proves nothing: both guards apply and refuse", () => {
    const unreadable = { unreadable: true } as const;
    expect(notionKbChildAllowed(page({ type: "page_id" }), unreadable)).toBe(false);
    expect(confluenceKbChildAllowed({ space: { key: "ENG" } }, unreadable)).toBe(false);
    expect(confluenceKbChildAllowed({ space: { key: "ENG" } }, { confluence: KB.confluence })).toBe(
      true,
    );
  });

  test("Notion: no Notion KB in the config cannot prove anything: false", () => {
    const ok = page({ type: "page_id" });
    expect(notionKbChildAllowed(ok, undefined)).toBe(false);
    expect(notionKbChildAllowed(ok, { confluence: KB.confluence })).toBe(false);
  });

  test("Confluence: both reply shapes (0.4.0 without ancestors, and 0.5.0's with them)", () => {
    // 0.5.0: `ancestors: Array<{ id: string | null; title: string | null }>`, top level first.
    const a = (...ids: Array<string | null>) => ids.map((id) => ({ id, title: null }));
    const cases: ReadonlyArray<readonly [unknown, boolean]> = [
      [conf({ space: { key: "ENG" } }), true],
      // 0.4.0 (no `ancestors` key): unknown, refused in the KB space.
      [conf({ space: { key: "KB" } }), false],
      [conf({ space: { key: "kb" } }), false],
      [conf({ space: { key: "KB" }, ancestors: a("1", "2") }), true],
      [conf({ space: { key: "KB" }, ancestors: [] }), true],
      [conf({ space: { key: " kb " }, ancestors: a("1", "42420", "424") }), true],
      [conf({ id: "77", space: { key: "KB" }, ancestors: a("1") }), true],
      // The KB parent at any depth: refused.
      [conf({ space: { key: "KB" }, ancestors: a("4242") }), false],
      [conf({ space: { key: "KB" }, ancestors: a("4242", "1") }), false],
      [conf({ space: { key: "KB" }, ancestors: a("1", "4242") }), false],
      [conf({ space: { key: "KB" }, ancestors: a("1", " 4242 ", "2") }), false],
      [conf({ space: { key: "KB" }, ancestors: a("1", "004242") }), false],
      [conf({ space: { key: "KB" }, ancestors: [{ id: 4242 }, { id: "9" }] }), false],
      // A null, missing or malformed entry in the KB space: unknown, refused.
      [conf({ space: { key: "KB" }, ancestors: a("1", null) }), false],
      [conf({ space: { key: "KB" }, ancestors: a(null) }), false],
      [conf({ space: { key: "KB" }, ancestors: [{ title: "x" }] }), false],
      [conf({ space: { key: "KB" }, ancestors: [{ id: "1" }, null] }), false],
      [conf({ space: { key: "KB" }, ancestors: [{ id: "1" }, "2"] }), false],
      [conf({ space: { key: "KB" }, ancestors: [{ id: "x1" }] }), false],
      [conf({ space: { key: "KB" }, ancestors: [{ id: "000" }] }), false],
      [conf({ space: { key: "KB" }, ancestors: [{ id: 9 }] }), false],
      [conf({ space: { key: "KB" }, ancestors: "4242" }), false],
      [conf({ space: { key: "KB" }, ancestors: null }), false],
      [conf({ space: { key: "KB" }, ancestors: { 0: { id: "1" } } }), false],
      // Another space: allowed whatever `ancestors` holds, unless it names the KB parent.
      [conf({ space: { key: "ENG" }, ancestors: a(null) }), true],
      [conf({ space: { key: "ENG" }, ancestors: a("1", "4242") }), false],
      [conf({ space: { key: "ENG" }, ancestors: [null, { id: "4242" }] }), false],
      // The page itself is the KB parent: refused in any space.
      [conf({ id: "4242", space: { key: "ENG" } }), false],
      [conf({ id: 4242, space: { key: "KB" }, ancestors: [] }), false],
      [conf({ space: { key: 1 } }), false],
      [conf({}), false],
      [{ ...conf({ space: { key: "ENG" } }), isError: true }, false],
    ];
    for (const [reply, want] of cases) {
      expect(confluenceKbChildAllowed(reply, KB), JSON.stringify(reply)).toBe(want);
    }
  });

  test("Confluence: no Confluence KB in the config: false", () => {
    const ok = conf({ space: { key: "ENG" } });
    expect(confluenceKbChildAllowed(ok, undefined)).toBe(false);
    expect(confluenceKbChildAllowed(ok, { notion: KB.notion })).toBe(false);
  });

  test("Confluence: a KB parent id that cannot be compared refuses in the KB space only", () => {
    const inKb = conf({ space: { key: "KB" }, ancestors: [{ id: "1", title: null }] });
    const inEng = conf({ space: { key: "ENG" }, ancestors: [{ id: "1", title: null }] });
    for (const parentPageId of ["", "  ", "kb-root", "0", "12.5"]) {
      const kb = { confluence: { spaceKey: "KB", parentPageId } };
      expect(confluenceKbChildAllowed(inKb, kb), parentPageId).toBe(false);
      expect(confluenceKbChildAllowed(inEng, kb), parentPageId).toBe(true);
    }
    // A padded or zero-led configured parent still matches its canonical ancestor.
    for (const parentPageId of [" 4242 ", "04242"]) {
      const kb = { confluence: { spaceKey: "KB", parentPageId } };
      const under = conf({ space: { key: "KB" }, ancestors: [{ id: "4242", title: null }] });
      expect(confluenceKbChildAllowed(under, kb), parentPageId).toBe(false);
      expect(confluenceKbChildAllowed(inKb, kb), parentPageId).toBe(true);
    }
  });

  test("Confluence: a malformed kb entry or a throwing reply getter refuses (fail closed)", () => {
    const ok = conf({ space: { key: "ENG" }, ancestors: [] });
    const bad = { confluence: { spaceKey: 7, parentPageId: "4242" } } as unknown as Parameters<
      typeof confluenceKbChildAllowed
    >[1];
    expect(confluenceKbChildAllowed(ok, bad)).toBe(false);
    const hostile = {
      get content(): never {
        throw new Error("boom");
      },
    };
    expect(confluenceKbChildAllowed(hostile, KB)).toBe(false);
  });
});

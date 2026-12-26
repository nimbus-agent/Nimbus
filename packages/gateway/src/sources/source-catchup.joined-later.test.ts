import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { LocalIndex } from "../index/local-index.ts";
import { catchupTypes, reconcileCatchupRows } from "./source-catchup.ts";
import { type SourcePass, sourceTypesFor } from "./source-kinds.ts";

describe("a built-in type that joined after its items could be indexed", () => {
  test.each(["decisions", "glossary"] satisfies SourcePass[])(
    "is caught up from the beginning by the %s pass; the others are not",
    (pass) => {
      const db = new Database(":memory:");
      LocalIndex.ensureSchema(db);
      const types = sourceTypesFor(pass);
      const main = { watermarkMs: 5_000, watermarkId: "z" };
      reconcileCatchupRows(db, pass, types, new Set(types), main);
      expect(catchupTypes(db, pass, types)).toEqual([
        { serviceType: "monday:issue", watermarkMs: 0, watermarkId: "" },
      ]);
    },
  );
});

import { Database } from "bun:sqlite";
import { LocalIndex } from "../../index/local-index.ts";
import { createNegationTools } from "../negation-tools.ts";

// Mastra's `Tool['execute']` field type declares `context` as a REQUIRED second parameter
// (`ToolExecuteFunction`), even though every tool in this codebase implements `execute` with
// just one — a narrower implementation is a valid assignment (bivariant params), but the FIELD's
// declared type still requires two, so calling `.execute({})` through that declared type is a
// compile error. `agent.test.ts` works around this the same way: cast to the one-argument shape
// actually implemented, rather than the wider declared type.
type ToolExecute = (input: unknown) => Promise<unknown>;
type ToolsMap = Record<string, { execute?: ToolExecute } | undefined>;

export function mkTools(index: LocalIndex): ToolsMap {
  return createNegationTools({ localIndex: index }) as unknown as ToolsMap;
}

export function freshIndex(): { index: LocalIndex; db: Database } {
  const db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  const index = new LocalIndex(db);
  return { index, db };
}

import { Database } from "bun:sqlite";
import { afterEach, beforeEach } from "bun:test";
import { type Harness, makeRemediationHarness } from "../../../test/helpers/remediation-harness.ts";
import { LocalIndex } from "../../index/local-index.ts";

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupRemediationTests() {
  let db: Database;

  let localIndex: LocalIndex;

  beforeEach(() => {
    db = new Database(":memory:");
    LocalIndex.ensureSchema(db);
    localIndex = new LocalIndex(db);
  });

  afterEach(() => db.close());

  const harness = (opts: Parameters<typeof makeRemediationHarness>[2] = {}): Harness =>
    makeRemediationHarness(db, localIndex, opts);

  return {
    get db() {
      return db;
    },
    get localIndex() {
      return localIndex;
    },
    harness,
  };
}

import { afterEach, describe, expect, test } from "bun:test";

import { createMemoryIndexDb } from "../../connectors/connector-sync-test-helpers.ts";
import { LocalIndex } from "../../index/local-index.ts";
import type { ServerCtx } from "./context.ts";
import { buildGateOnlyExecutor } from "./gate-only-executor.ts";

const db = createMemoryIndexDb();
afterEach(() => db.close());

describe("buildGateOnlyExecutor", () => {
  test("an action that needs no approval still reaches no connector: the dispatch rejects", async () => {
    const ctx = { consentImpl: {}, options: {} } as unknown as ServerCtx;
    const executor = buildGateOnlyExecutor(ctx, new LocalIndex(db), "c1", "nothing to dispatch to");
    await expect(executor.execute({ type: "file.read", payload: {} })).rejects.toThrow(
      "nothing to dispatch to",
    );
  });
});

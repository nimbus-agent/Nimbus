import { afterEach, describe, expect, test } from "bun:test";
import { KnownNamespaceStore } from "../index/known-namespace-store.ts";
import { LocalIndex } from "../index/local-index.ts";
import { openMigratedMemoryDb } from "../index/migrated-db-template.ts";
import { emitPreflightBrief, type PreflightContext, runPreflight } from "./preflight.ts";

const INPUT = { ref: "HEAD~1..HEAD", namespace: "project:zurich", changedSurface: ["api.ts"] };

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** A context with no paired peer, so nothing is ever sent. */
function unpaired(notify: PreflightContext["notify"] = () => {}): PreflightContext {
  const db = openMigratedMemoryDb();
  closers.push(() => db.close());
  return {
    db,
    index: new LocalIndex(db),
    selfIdentity: { publicKey: new Uint8Array(32), secretKey: new Uint8Array(32) },
    store: new KnownNamespaceStore(db),
    notify,
    sessionId: "s1",
  };
}

describe("preflight with no paired peer", () => {
  test("is incomplete, not failed, and says how to pair one", async () => {
    const brief = await runPreflight(INPUT, unpaired());
    expect(brief.downstreams).toEqual([]);
    expect(brief.anyFailed).toBe(false);
    expect(brief.anyIncomplete).toBe(true);
    expect(brief.gaps.map((g) => g.detail)).toContain("no paired peers — run `nimbus team pair`");
  });

  test("announces the brief under the preflight notification", async () => {
    const ready = Promise.withResolvers<string>();
    const ctx = unpaired((method) => ready.resolve(method));
    expect(await emitPreflightBrief(INPUT, ctx)).toEqual({ sessionId: "s1" });
    expect(await ready.promise).toBe("preflight.briefReady");
  });
});

// `connector remove trivy` covers the WHOLE sync invocation (PR #2430 review): a pass still waiting
// on the rate limiter or on the remote lookup when the removal runs writes nothing, and a sync that
// starts after the removal writes nothing either (the syncable is never registered again in-process).

import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { defaultTrivyConfig } from "../../config/trivy-toml.ts";
import type { Syncable, SyncContext } from "../../sync/types.ts";
import { openMemoryIndexDatabase } from "../../testing/bun-test-support.ts";
import { EMPTY_NIMBUS_VAULT, syncTestContext } from "../connector-sync-test-helpers.ts";
import {
  type FakeRunner,
  fakeRunner,
  itemRows,
  type Workspace,
  workspace,
} from "./trivy-pass.test-helpers.ts";
import { trivyFixtureReport } from "./trivy-report.test-helpers.ts";
import { createTrivySyncable } from "./trivy-syncable.ts";

let w: Workspace;
let db: Database;
let runner: FakeRunner;
let repo = "";
beforeEach(() => {
  w = workspace();
  db = openMemoryIndexDatabase();
  runner = fakeRunner();
  repo = w.repo("app");
  runner.scripts.set(repo, { ok: true, report: trivyFixtureReport() });
});
afterEach(() => {
  db.close();
  w.cleanup();
});

function build(
  remoteUrl: (repo: string) => Promise<string | null> = () => Promise.resolve(null),
): Syncable {
  return createTrivySyncable({
    config: () => ({ ...defaultTrivyConfig(), enabled: true }),
    cacheDir: join(w.base, "cache"),
    sandbox: { canConfine: () => null },
    resolveBinary: () => "/opt/trivy",
    runner,
    remoteUrl,
    roots: () => ({ toml: [w.root(w.ws)], registered: [] }),
  });
}

/** A context whose rate limiter holds the pass until `release` is called. */
function gatedContext(): { ctx: SyncContext; waiting: Promise<void>; release: () => void } {
  const base = syncTestContext(db, EMPTY_NIMBUS_VAULT, "trivy");
  let release = (): void => undefined;
  let entered = (): void => undefined;
  const waiting = new Promise<void>((res) => {
    entered = res;
  });
  const gate = new Promise<void>((res) => {
    release = res;
  });
  // This context's own limiter instance: its `acquire` waits on the gate.
  base.rateLimiter.acquire = (): Promise<void> => {
    entered();
    return gate;
  };
  return { ctx: base, waiting, release };
}

describe("removal aborts the whole Trivy sync invocation", () => {
  test("a control pass with no removal writes its findings", async () => {
    await build().sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "trivy"), null);
    expect(itemRows(db).length).toBeGreaterThan(0);
  });

  test("a removal while the pass waits on the rate limiter: nothing scanned, nothing written", async () => {
    const s = build();
    const g = gatedContext();
    const pending = s.sync(g.ctx, null);
    await g.waiting;
    await s.abortForRemoval?.();
    g.release();
    const r = await pending;
    expect(r.itemsUpserted).toBe(0);
    expect(runner.scanned).toEqual([]);
    expect(itemRows(db)).toEqual([]);
  });

  test("a removal while the pass waits on the remote lookup: nothing written", async () => {
    let entered = (): void => undefined;
    const looking = new Promise<void>((res) => {
      entered = res;
    });
    let answer = (_: string | null): void => undefined;
    const remote = (): Promise<string | null> => {
      entered();
      return new Promise((res) => {
        answer = res;
      });
    };
    const s = build(remote);
    const pending = s.sync(syncTestContext(db, EMPTY_NIMBUS_VAULT, "trivy"), null);
    await looking;
    await s.abortForRemoval?.();
    answer(null);
    const r = await pending;
    expect(r.itemsUpserted).toBe(0);
    expect(runner.scanned).toEqual([]);
    expect(itemRows(db)).toEqual([]);
  });

  test("a sync that starts after the removal writes nothing and takes no rate-limit slot", async () => {
    const s = build();
    await s.abortForRemoval?.();
    const g = gatedContext();
    g.release();
    let acquired = false;
    void g.waiting.then(() => {
      acquired = true;
    });
    const r = await s.sync(g.ctx, null);
    await Promise.resolve();
    expect(acquired).toBe(false);
    expect(r.itemsUpserted).toBe(0);
    expect(runner.scanned).toEqual([]);
    expect(itemRows(db)).toEqual([]);
  });
});

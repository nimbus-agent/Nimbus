// The Trivy runner's abortPass (`connector remove trivy`, final review M3) and the download's volume
// check (M5). Fake sandbox; no real process.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  DAY,
  downloadWrites,
  fakeSandbox,
  NOW,
  type SpawnCall,
  scanWrites,
  type TrivyHarness,
  trivyHarness,
  writeDb,
} from "./trivy-runner.test-helpers.ts";
import { createTrivyRunner, TRIVY_PASS_ABORTED } from "./trivy-runner.ts";

let h: TrivyHarness;
beforeEach(() => {
  h = trivyHarness();
});
afterEach(() => h.cleanup());

const live = (): string => join(h.cacheRoot, "db");

describe("abortPass", () => {
  test("kills the live scan, aborts the rest of the pass, and a later pass runs normally", async () => {
    writeDb(live(), NOW + DAY);
    const other = join(h.root, "repo2");
    mkdirSync(other);
    let runner: ReturnType<typeof createTrivyRunner> | undefined;
    let aborted: Promise<void> | undefined;
    const sb = fakeSandbox((call) => {
      if (sb.calls.length === 1) {
        call.child.onKill = () => call.child.finish(null);
        aborted = runner?.abortPass();
        return;
      }
      scanWrites("{}")(call);
    });
    runner = createTrivyRunner(h.deps(sb));
    const seen: { first: boolean; second: unknown; abortedAfter: boolean }[] = [];
    await runner.exclusive(async (s) => {
      const first = await s.scan(h.repo);
      const second = await s.scan(other);
      seen.push({ first: first.ok, second, abortedAfter: s.isAborted() });
    });
    await aborted;
    expect(seen).toEqual([
      { first: false, second: { ok: false, reason: TRIVY_PASS_ABORTED }, abortedAfter: true },
    ]);
    expect(sb.calls).toHaveLength(1);
    expect((sb.calls[0] as SpawnCall).child.signals).toEqual(["SIGKILL"]);
    // Not a shutdown: the runner still works, and a new pass is not aborted.
    expect(runner.isStopping()).toBe(false);
    const later = await runner.exclusive(async (s) => ({
      r: await s.scan(h.repo),
      a: s.isAborted(),
    }));
    expect(later.r.ok).toBe(true);
    expect(later.a).toBe(false);
  });

  test("a pass queued behind the holder when abortPass runs is aborted too", async () => {
    writeDb(live(), NOW + DAY);
    const sb = fakeSandbox(scanWrites("{}"));
    const runner = createTrivyRunner(h.deps(sb));
    let release: () => void = () => undefined;
    const holder = runner.exclusive(
      () =>
        new Promise<void>((r) => {
          release = r;
        }),
    );
    const queued = runner.exclusive(async (s) => ({ r: await s.scan(h.repo), a: s.isAborted() }));
    const abort = runner.abortPass();
    // The holder's body (which sets `release`) starts on a later tick than the call.
    await Bun.sleep(5);
    release();
    await holder;
    await abort;
    const q = await queued;
    expect(q).toEqual({ r: { ok: false, reason: TRIVY_PASS_ABORTED }, a: true });
    expect(sb.calls).toHaveLength(0);
  });

  test("an aborted download is not retried and writes no second row", async () => {
    let runner: ReturnType<typeof createTrivyRunner> | undefined;
    let aborted: Promise<void> | undefined;
    const sb = fakeSandbox((call) => {
      call.child.onKill = () => call.child.finish(1);
      aborted = runner?.abortPass();
    });
    runner = createTrivyRunner(h.deps(sb));
    const r = await runner.exclusive((s) => s.updateDatabase());
    await aborted;
    expect(r.outcome).toBe("failed");
    expect(sb.calls).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
    // The next pass downloads again (with its own row).
    const sb2 = fakeSandbox(downloadWrites());
    const r2 = await createTrivyRunner(h.deps(sb2)).updateDatabase();
    expect(r2.outcome).toBe("updated");
  });

  test("abortPass with nothing running resolves and changes nothing", async () => {
    writeDb(live(), NOW + DAY);
    const runner = createTrivyRunner(h.deps(fakeSandbox(scanWrites("{}"))));
    await runner.abortPass();
    expect((await runner.scan(h.repo)).ok).toBe(true);
  });
});

describe("the download's volume (M5)", () => {
  test("a cache on another volume than the run root: refused before the row, nothing spawned", async () => {
    const sb = fakeSandbox(downloadWrites());
    const device = (p: string): number => (p === h.cacheRoot ? 2 : 1);
    const r = await createTrivyRunner(h.deps(sb, { device })).updateDatabase();
    expect(r.outcome).toBe("failed");
    expect(r.reason).toBe(
      `Trivy's database cache (${h.cacheRoot}) is on a different volume from its download directory (${h.runRoot}), so a download could not be moved into place; keep both on one volume`,
    );
    expect(sb.calls).toHaveLength(0);
    expect(h.rows()).toHaveLength(0);
  });

  test("the same volume downloads as before", async () => {
    const sb = fakeSandbox(downloadWrites());
    const r = await createTrivyRunner(h.deps(sb, { device: () => 7 })).updateDatabase();
    expect(r.outcome).toBe("updated");
    expect(h.rows()).toHaveLength(1);
  });

  test("free space is asked of the cache root's real volume, not the run root", async () => {
    const asked: string[] = [];
    const sb = fakeSandbox(downloadWrites());
    await createTrivyRunner(
      h.deps(sb, {
        freeBytes: (d) => {
          asked.push(d);
          return 100 * 1024 * 1024 * 1024;
        },
      }),
    ).updateDatabase();
    expect(asked).toHaveLength(1);
    // The cache root does not exist yet: its nearest existing ancestor's real path is measured.
    expect(asked).toEqual([realpathSync(h.root)]);
  });
});

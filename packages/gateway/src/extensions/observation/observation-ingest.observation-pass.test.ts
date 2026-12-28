import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  deleteObservationFilesFor,
  ensureObservationDir,
  extensionObservationDirFor,
  ingestObservationFiles,
  listObservationFiles,
  observationPrefixFor,
  runObservationPass,
  startObservationIngest,
} from "./observation-ingest.ts";
import {
  body,
  EXT,
  RUN,
  setupObservationIngestTests,
} from "./testing/observation-ingest.test-helpers.ts";

const fixture = setupObservationIngestTests();
const { deps, put } = fixture;

describe("listObservationFiles", () => {
  test("orders by run, then by sequence number numerically; unparsable names last", () => {
    const other = "ext_z.1700000000000.00000000";
    for (const n of [
      `${RUN}.10.json`,
      `${RUN}.9.json`,
      `${other}.0.json`,
      "zz.json",
      `${RUN}.0.json`,
      `${RUN}.0.1.abcd.tmp`,
    ]) {
      put(n, "{}");
    }
    expect(listObservationFiles(fixture.dir)).toEqual([
      `${RUN}.0.json`,
      `${RUN}.9.json`,
      `${RUN}.10.json`,
      `${other}.0.json`,
      "zz.json",
    ]);
  });
});

describe("deleteObservationFilesFor", () => {
  test("removes only that service id's windows and temps", () => {
    put("ext_a.1.00000000.0.json", "{}");
    put("ext_a.1.00000000.1.99.abcd.tmp", "{");
    put("ext_ab.1.00000000.0.json", "{}");
    put("ext_b.1.00000000.0.json", "{}");
    deleteObservationFilesFor(fixture.dir, "ext_a");
    expect(readdirSync(fixture.dir).sort((a, b) => (a < b ? -1 : 1))).toEqual([
      "ext_ab.1.00000000.0.json",
      "ext_b.1.00000000.0.json",
    ]);
  });

  test("a missing directory is a no-op", () => {
    expect(() => deleteObservationFilesFor(join(fixture.root, "nope"), "ext_a")).not.toThrow();
  });
});

describe("the directory and the prefix", () => {
  test("the directory is <dataDir>/extension-observations, created owner-only", () => {
    const dataDir = join(fixture.root, "data");
    const made = ensureObservationDir(dataDir);
    expect(made).toBe(join(dataDir, "extension-observations"));
    expect(extensionObservationDirFor(dataDir)).toBe(made);
    expect(statSync(made).isDirectory()).toBe(true);
    if (process.platform !== "win32") expect(statSync(made).mode & 0o777).toBe(0o700);
    // Idempotent.
    expect(ensureObservationDir(dataDir)).toBe(made);
  });

  test("the prefix is <dir>/<serviceId>.<ms>.<8 hex>, and its files parse as window files", () => {
    const p = observationPrefixFor(fixture.dir, "ext_com_example_a", () => 1234);
    expect(p.startsWith(join(fixture.dir, "ext_com_example_a.1234."))).toBe(true);
    expect(p.slice(join(fixture.dir, "ext_com_example_a.1234.").length)).toMatch(/^[0-9a-f]{8}$/);
    expect(observationPrefixFor(fixture.dir, "ext_x")).not.toBe(
      observationPrefixFor(fixture.dir, "ext_x"),
    );
    writeFileSync(`${p}.0.json`, JSON.stringify(body()));
    expect(ingestObservationFiles(deps())).toMatchObject({ applied: 1, rejected: 0 });
  });
});

describe("startObservationIngest", () => {
  test("ingests at once, then on the timer, and stops ingesting after stop()", async () => {
    put(`${RUN}.0.json`, body());
    const stop = startObservationIngest(deps(), 20);
    try {
      expect(readdirSync(fixture.dir)).toEqual([]);
      put(`${RUN}.1.json`, body({ seq: 1, runStart: false }));
      const start = Date.now();
      while (readdirSync(fixture.dir).length > 0 && Date.now() - start < 5000) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(readdirSync(fixture.dir)).toEqual([]);
    } finally {
      stop();
    }
    const late = put(`${RUN}.2.json`, body({ seq: 2, runStart: false }));
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(late)).toBe(true);
  });
});

describe("touched and runObservationPass", () => {
  test("ingest returns the label of every applied window, and none for a duplicate or reject", () => {
    put(`${RUN}.0.json`, body());
    put(
      `${RUN}.1.json`,
      body({ seq: 1, runStart: false, label: { extensionId: EXT, version: "1.1.0" } }),
    );
    put(`${RUN}.2.json`, "not json");
    expect(ingestObservationFiles(deps())).toEqual({
      applied: 2,
      rejected: 1,
      touched: [
        { extensionId: EXT, version: "1.0.0" },
        { extensionId: EXT, version: "1.1.0" },
      ],
    });
  });

  test("a pass hands what it applied to the notifier; nothing applied, no call", async () => {
    const calls: unknown[] = [];
    const d = deps({ notifier: { afterIngest: async (t) => void calls.push(t) } });
    expect(await runObservationPass(d)).toBe(true);
    expect(calls).toEqual([]);
    put(`${RUN}.0.json`, body());
    await runObservationPass(d);
    expect(calls).toEqual([[{ extensionId: EXT, version: "1.0.0" }]]);
  });

  test("a pass that finds one running with the same deps is skipped", async () => {
    let release = (): void => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    const d = deps({
      notifier: {
        afterIngest: async () => {
          calls += 1;
          await gate;
        },
      },
    });
    put(`${RUN}.0.json`, body());
    const first = runObservationPass(d);
    put(`${RUN}.1.json`, body({ seq: 1, runStart: false }));
    expect(await runObservationPass(d)).toBe(false);
    // The skipped pass ingested nothing: the file waits for the next one.
    expect(readdirSync(fixture.dir)).toEqual([`${RUN}.1.json`]);
    release();
    expect(await first).toBe(true);
    expect(await runObservationPass(d)).toBe(true);
    expect(calls).toBe(2);
  });

  test("a notifier that rejects is logged, and the pass still resolves", async () => {
    put(`${RUN}.0.json`, body());
    const d = deps({
      notifier: { afterIngest: () => Promise.reject(new Error("boom")) },
    });
    expect(await runObservationPass(d)).toBe(true);
    expect(fixture.logs.some((l) => l.includes("boom"))).toBe(true);
    // The next pass runs: the flag was cleared.
    expect(await runObservationPass(d)).toBe(true);
  });
});

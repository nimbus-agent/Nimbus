// The Trivy runner with a fake sandbox (Task 3.2): refusals, the due logic, the exact children,
// the egress row per spawned attempt, the retry, the move, and the lock. No real process.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { freeBytesOf } from "./trivy-disk.ts";
import {
  argAfter,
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
import { createTrivyRunner } from "./trivy-runner.ts";

let h: TrivyHarness;
beforeEach(() => {
  h = trivyHarness();
});
afterEach(() => h.cleanup());

const HOSTS = [
  "mirror.gcr.io",
  "ghcr.io",
  "pkg-containers.githubusercontent.com",
  "googlecode.l.googleusercontent.com",
];
const live = (): string => join(h.cacheRoot, "db");
const tag = (): string => readFileSync(join(live(), "trivy.db"), "utf8");
const MISSING = (): string =>
  `Trivy's vulnerability database is missing; set [trivy] offline = false once, or place one in ${live()}`;

describe("download refusals: no row, no spawn", () => {
  test("not installed", async () => {
    const sb = fakeSandbox(downloadWrites());
    const r = await createTrivyRunner(
      h.deps(sb, { resolveBinary: () => undefined }),
    ).updateDatabase();
    expect(r.outcome).toBe("failed");
    expect(r.reason).toStartWith("Trivy is not installed");
    expect(sb.calls).toHaveLength(0);
    expect(h.rows()).toHaveLength(0);
  });

  test("the sandbox cannot confine the download", async () => {
    const sb = fakeSandbox(downloadWrites(), { confine: "no host filter" });
    const r = await createTrivyRunner(h.deps(sb)).updateDatabase();
    expect(r).toEqual({
      outcome: "failed",
      databaseReady: false,
      reason: "the sandbox cannot confine Trivy's database download: no host filter",
    });
    expect(sb.calls).toHaveLength(0);
    expect(h.rows()).toHaveLength(0);
  });

  test("an egress append that throws: that download is not spawned, and no retry", async () => {
    h.db.exec("DROP TABLE egress_ledger");
    const sb = fakeSandbox(downloadWrites());
    const r = await createTrivyRunner(h.deps(sb)).updateDatabase();
    expect(r.reason).toBe("egress ledger unavailable");
    expect(sb.calls).toHaveLength(0);
  });

  test("offline with the database missing: the missing reason, no spawn, no row", async () => {
    h.config = { ...h.config, offline: true };
    const sb = fakeSandbox(downloadWrites());
    const r = await createTrivyRunner(h.deps(sb)).updateDatabase();
    expect(r).toEqual({ outcome: "failed", databaseReady: false, reason: MISSING() });
    expect(sb.calls).toHaveLength(0);
    expect(sb.confineCalls).toHaveLength(0);
    expect(h.rows()).toHaveLength(0);
  });

  test("offline with a stale database: never due, ready", async () => {
    h.config = { ...h.config, offline: true };
    writeDb(live(), NOW - DAY, "old");
    const sb = fakeSandbox(downloadWrites());
    const r = await createTrivyRunner(h.deps(sb)).updateDatabase();
    expect(r).toEqual({ outcome: "not_due", databaseReady: true });
    expect(sb.calls).toHaveLength(0);
  });

  test("too little free space: a reason before the row", async () => {
    const sb = fakeSandbox(downloadWrites());
    const r = await createTrivyRunner(h.deps(sb, { freeBytes: () => 1024 })).updateDatabase();
    expect(r.reason).toBe(
      `not enough free disk space for Trivy's database download (about 4 GB is needed on the volume of ${h.cacheRoot})`,
    );
    expect(sb.calls).toHaveLength(0);
    expect(h.rows()).toHaveLength(0);
  });

  test("free space that cannot be measured does not refuse", async () => {
    const sb = fakeSandbox(downloadWrites());
    const r = await createTrivyRunner(h.deps(sb, { freeBytes: () => undefined })).updateDatabase();
    expect(r.outcome).toBe("updated");
    expect(freeBytesOf(h.root)).toBeGreaterThan(0);
    expect(freeBytesOf(join(h.root, "absent"))).toBeUndefined();
  });
});

describe("due logic per metadata.json", () => {
  const cases: Array<[string, () => void]> = [
    ["missing", () => undefined],
    [
      "malformed",
      () => {
        writeDb(live(), NOW + DAY);
        writeFileSync(join(live(), "metadata.json"), "{");
      },
    ],
    ["past", () => writeDb(live(), NOW - 1)],
  ];
  for (const [name, arrange] of cases) {
    test(`${name}: one row, then one download`, async () => {
      arrange();
      const sb = fakeSandbox((call) => {
        expect(h.rows()).toHaveLength(1); // the row exists before the child runs
        downloadWrites()(call);
      });
      const r = await createTrivyRunner(h.deps(sb)).updateDatabase();
      expect(r).toEqual({ outcome: "updated", databaseReady: true });
      expect(sb.calls).toHaveLength(1);
      expect(tag()).toBe("new");
    });
  }

  test("future NextUpdate: not due, ZERO rows, ZERO spawns", async () => {
    writeDb(live(), NOW + DAY, "fresh");
    const sb = fakeSandbox(downloadWrites());
    const r = await createTrivyRunner(h.deps(sb)).updateDatabase();
    expect(r).toEqual({ outcome: "not_due", databaseReady: true });
    expect(sb.calls).toHaveLength(0);
    expect(sb.confineCalls).toHaveLength(0);
    expect(h.rows()).toHaveLength(0);
    expect(tag()).toBe("fresh");
  });
});

describe("the download child", () => {
  test("exact policy, args, cwd and env; the row names trivy.db.download", async () => {
    const sb = fakeSandbox(downloadWrites());
    await createTrivyRunner(h.deps(sb)).updateDatabase();
    const c = sb.calls[0] as SpawnCall;
    const home = c.opts.cwd;
    const runId = (h.rows()[0] as { source_id: string }).source_id;
    expect(home).toBe(join(h.runRoot, runId, "home"));
    expect(c.cmd).toBe(h.bin);
    expect(c.args).toEqual([
      "fs",
      "--download-db-only",
      "--cache-dir",
      join(home, "cache"),
      "--no-progress",
      "--quiet",
      "--skip-version-check",
      "--disable-telemetry",
    ]);
    expect(c.opts.policy).toEqual({
      id: `com.nimbus.trivy.${runId}`,
      permissions: { network: HOSTS, filesystem: { read: [h.bin], write: [] } },
    });
    for (const k of ["HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "USERPROFILE", "APPDATA"]) {
      expect(c.opts.env[k]).toBe(home);
    }
    for (const k of ["LOCALAPPDATA", "TMPDIR", "TMP", "TEMP"]) expect(c.opts.env[k]).toBe(home);
    expect(c.opts.env["TRIVY_CACHE_DIR"]).toBe(join(home, "cache"));
    expect(c.opts.stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(c.opts.releaseGrantsOnExit).toBe(true);
    expect(h.rows()).toEqual([
      { method: "trivy.db.download", source_id: runId, source_type: "sync", destination: "trivy" },
    ]);
    expect(existsSync(join(h.runRoot, runId))).toBe(false);
  });

  test("a failed first attempt retries ONCE against ghcr.io in a fresh home: two rows", async () => {
    const sb = fakeSandbox((call) => {
      expect(h.rows()).toHaveLength(sb.calls.length);
      if (sb.calls.length === 1) call.child.finish(1, "", "FATAL mirror 404");
      else downloadWrites()(call);
    });
    const r = await createTrivyRunner(h.deps(sb)).updateDatabase();
    expect(r).toEqual({ outcome: "updated", databaseReady: true });
    expect(sb.calls).toHaveLength(2);
    const [a, b] = sb.calls as [SpawnCall, SpawnCall];
    expect(a.args).not.toContain("--db-repository");
    expect(b.args.slice(-2)).toEqual(["--db-repository", "ghcr.io/aquasecurity/trivy-db:2"]);
    expect(a.opts.cwd).not.toBe(b.opts.cwd);
    const rows = h.rows();
    expect(rows.map((x) => x.method)).toEqual(["trivy.db.download", "trivy.db.download"]);
    expect(b.opts.cwd).toBe(join(h.runRoot, (rows[1] as { source_id: string }).source_id, "home"));
  });

  test("both attempts fail: failed; the old database stays and is reported ready (stale)", async () => {
    writeDb(live(), NOW - DAY, "old");
    const sb = fakeSandbox((call) => call.child.finish(1, "", "secret path"));
    const r = await createTrivyRunner(h.deps(sb)).updateDatabase();
    expect(r).toEqual({
      outcome: "failed",
      databaseReady: true,
      reason: "Trivy's database download failed: Trivy exited with code 1",
    });
    expect(tag()).toBe("old");
    expect(h.rows()).toHaveLength(2);
  });

  test("each attempt's row is already written at the moment its child is spawned", async () => {
    const sb = fakeSandbox((call) =>
      sb.calls.length === 1 ? call.child.finish(1) : downloadWrites()(call),
    );
    const spawn = sb.spawn;
    const rowsAtSpawn: number[] = [];
    sb.spawn = (cmd, args, opts) => {
      rowsAtSpawn.push(h.rows().length);
      return spawn(cmd, args, opts);
    };
    await createTrivyRunner(h.deps(sb)).updateDatabase();
    expect(rowsAtSpawn).toEqual([1, 2]);
  });

  test("a spawn that throws is a reason and is NOT retried: one row, one spawn attempt", async () => {
    const sb = fakeSandbox(downloadWrites());
    let n = 0;
    sb.spawn = () => {
      n++;
      throw new Error("EACCES");
    };
    const r = await createTrivyRunner(h.deps(sb)).updateDatabase();
    expect(r).toEqual({
      outcome: "failed",
      databaseReady: false,
      reason: "Trivy could not be started",
    });
    expect(n).toBe(1);
    expect(h.rows()).toHaveLength(1);
  });

  test("a --cache-dir the child replaced with a link: refused, old cache kept, target untouched", async () => {
    writeDb(live(), NOW - DAY, "old");
    const target = join(h.root, "user-trivy-cache");
    writeDb(join(target, "db"), NOW + DAY, "user");
    const sb = fakeSandbox((call) => {
      const cacheDir = argAfter(call, "--cache-dir");
      rmSync(cacheDir, { recursive: true, force: true });
      symlinkSync(target, cacheDir, "junction");
      call.child.finish(0);
    });
    const r = await createTrivyRunner(h.deps(sb)).updateDatabase();
    expect(r).toEqual({
      outcome: "failed",
      databaseReady: true,
      reason: "the download was refused: the download is a link, not a directory",
    });
    expect(sb.calls).toHaveLength(1);
    expect(tag()).toBe("old");
    expect(readFileSync(join(target, "db", "trivy.db"), "utf8")).toBe("user");
  });

  test("a refused (hard-linked) database gets its own reason offline and for a scan", async () => {
    writeDb(live(), NOW + DAY);
    linkSync(join(live(), "trivy.db"), join(h.root, "second-name"));
    const refused = `Trivy's database at ${live()} is refused: it contains a hard-linked file`;
    h.config = { ...h.config, offline: true };
    const sb = fakeSandbox(downloadWrites());
    expect((await createTrivyRunner(h.deps(sb)).updateDatabase()).reason).toBe(refused);
    expect(await createTrivyRunner(h.deps(sb)).scan(h.repo)).toEqual({
      ok: false,
      reason: refused,
    });
    expect(sb.calls).toHaveLength(0);
  });

  test("a first download with no live database moves in; no policy/ is ever created", async () => {
    const sb = fakeSandbox(downloadWrites());
    await createTrivyRunner(h.deps(sb)).updateDatabase();
    expect(tag()).toBe("new");
    expect(existsSync(join(h.cacheRoot, "policy"))).toBe(false);
  });
});

describe("the move refuses a bad download and keeps the old cache", () => {
  const plants: Array<[string, (cacheDir: string) => void, string]> = [
    [
      "a symlink",
      (d) => symlinkSync(h.root, join(d, "db", "link"), "junction"),
      "the download contains a symbolic link",
    ],
    [
      "a hard link",
      (d) => linkSync(join(d, "db", "trivy.db"), join(h.root, "planted")),
      "the download contains a hard-linked file",
    ],
    [
      "a policy/ directory",
      (d) => mkdirSync(join(d, "policy", "content"), { recursive: true }),
      "the download contains a policy directory",
    ],
    [
      "no trivy.db",
      (d) => renameSync(join(d, "db", "trivy.db"), join(d, "x")),
      "the download has no valid database",
    ],
  ];
  for (const [name, plant, reason] of plants) {
    test(name, async () => {
      writeDb(live(), NOW - DAY, "old");
      const sb = fakeSandbox(downloadWrites("new", plant));
      const r = await createTrivyRunner(h.deps(sb)).updateDatabase();
      expect(r).toEqual({
        outcome: "failed",
        databaseReady: true,
        reason: `the download was refused: ${reason}`,
      });
      expect(sb.calls).toHaveLength(1); // a refused move is not retried
      expect(tag()).toBe("old");
      expect(existsSync(join(h.cacheRoot, "policy"))).toBe(false);
    });
  }

  test("a failure between the two renames restores the old database", async () => {
    writeDb(live(), NOW - DAY, "old");
    let n = 0;
    const rename = (a: string, b: string): void => {
      n++;
      if (n === 2) throw Object.assign(new Error("x"), { code: "EIO" });
      renameSync(a, b);
    };
    const r = await createTrivyRunner(
      h.deps(fakeSandbox(downloadWrites()), { rename }),
    ).updateDatabase();
    expect(r.reason).toBe(
      "the download was refused: the new database could not be moved into place",
    );
    expect(tag()).toBe("old");
  });

  test("a leftover db.old-* is restored before the due check (no download)", async () => {
    writeDb(join(h.cacheRoot, "db.old-0a1b2c"), NOW + DAY, "restored");
    const sb = fakeSandbox(downloadWrites());
    const r = await createTrivyRunner(h.deps(sb)).updateDatabase();
    expect(r.outcome).toBe("not_due");
    expect(sb.calls).toHaveLength(0);
    expect(tag()).toBe("restored");
  });
});

describe("the scan child", () => {
  test("exact policy, args and env; the report is parsed from --output", async () => {
    writeDb(live(), NOW - DAY);
    const sb = fakeSandbox(scanWrites('{"SchemaVersion":2,"Results":[]}'));
    const r = await createTrivyRunner(h.deps(sb)).scan(h.repo);
    expect(r).toEqual({ ok: true, report: { SchemaVersion: 2, Results: [] } });
    const c = sb.calls[0] as SpawnCall;
    const home = c.opts.cwd;
    expect(c.args).toEqual([
      "fs",
      h.repo,
      "--scanners",
      "vuln,misconfig",
      "--format",
      "json",
      "--output",
      join(home, "report.json"),
      "--cache-dir",
      h.cacheRoot,
      "--cache-backend",
      "memory",
      "--skip-db-update",
      "--skip-java-db-update",
      "--skip-check-update",
      "--offline-scan",
      "--skip-version-check",
      "--disable-telemetry",
      "--no-progress",
      "--quiet",
      "--timeout",
      "600s",
    ]);
    expect(c.opts.policy.id).toStartWith("com.nimbus.trivy.");
    expect(c.opts.policy.permissions).toEqual({
      network: [],
      filesystem: { read: [h.bin, h.cacheRoot, h.repo], write: [] },
    });
    expect(c.opts.env["TRIVY_CACHE_DIR"]).toBe(h.cacheRoot);
    expect(c.opts.env["TMPDIR"]).toBe(home);
    expect(c.opts.releaseGrantsOnExit).toBe(true);
    expect(h.rows()).toHaveLength(0);
    expect(existsSync(home)).toBe(false);
    expect(existsSync(join(h.cacheRoot, "policy"))).toBe(false);
  });

  test("refusals: not installed, no database, not a directory, cannot confine", async () => {
    const sb = fakeSandbox(scanWrites("{}"));
    const none = createTrivyRunner(h.deps(sb, { resolveBinary: () => undefined }));
    expect((await none.scan(h.repo)).ok).toBe(false);
    expect(await createTrivyRunner(h.deps(sb)).scan(h.repo)).toEqual({
      ok: false,
      reason: MISSING(),
    });
    writeDb(live(), NOW + DAY);
    expect(await createTrivyRunner(h.deps(sb)).scan(join(h.root, "nope"))).toEqual({
      ok: false,
      reason: "the repository is not a directory",
    });
    const refusing = fakeSandbox(scanWrites("{}"), { confine: "no bwrap" });
    expect(await createTrivyRunner(h.deps(refusing)).scan(h.repo)).toEqual({
      ok: false,
      reason: "the sandbox cannot confine Trivy on this machine: no bwrap",
    });
    expect(sb.calls).toHaveLength(0);
    expect(refusing.calls).toHaveLength(0);
  });

  const reports: Array<[string, (call: SpawnCall) => void, string, number?]> = [
    [
      "a symlinked report",
      (call) => {
        const target = join(h.root, "elsewhere.json");
        writeFileSync(target, "{}");
        symlinkSync(target, argAfter(call, "--output"), "file");
        call.child.finish(0);
      },
      "Trivy's report is not a regular file",
    ],
    [
      "a hard-linked report",
      (call) => {
        const target = join(h.root, "elsewhere.json");
        writeFileSync(target, "{}");
        linkSync(target, argAfter(call, "--output"));
        call.child.finish(0);
      },
      "Trivy's report is a hard link",
    ],
    [
      "an over-cap report",
      scanWrites(`{"x":"${"a".repeat(100)}"}`),
      "Trivy's report is too large",
      64,
    ],
    ["no report", (call) => call.child.finish(0), "Trivy wrote no report"],
    ["an unparseable report", scanWrites("{nope"), "Trivy's report could not be read"],
  ];
  for (const [name, behave, reason, maxReportBytes] of reports) {
    test(`${name} is refused`, async () => {
      writeDb(live(), NOW + DAY);
      const sb = fakeSandbox(behave);
      const over = maxReportBytes === undefined ? {} : { maxReportBytes };
      expect(await createTrivyRunner(h.deps(sb, over)).scan(h.repo)).toEqual({ ok: false, reason });
    });
  }
});

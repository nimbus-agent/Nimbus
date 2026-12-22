import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load as loadSqliteVec } from "sqlite-vec";
import {
  DARWIN_SQLITE_CANDIDATES,
  DEFAULT_FULL_SQLITE_DEPS,
  installFullSqlite,
} from "./sqlite-runtime.ts";
import { makeDeps } from "./testing/sqlite-runtime.test-helpers.ts";

describe("DEFAULT_FULL_SQLITE_DEPS — the production bindings themselves", () => {
  test("reports the real platform and reads the real environment", () => {
    expect(DEFAULT_FULL_SQLITE_DEPS.platform).toBe(process.platform);
    const name = "NIMBUS_SQLITE_RUNTIME_PROBE";
    expect(DEFAULT_FULL_SQLITE_DEPS.env(name)).toBeUndefined();
    process.env[name] = "probe-value";
    try {
      expect(DEFAULT_FULL_SQLITE_DEPS.env(name)).toBe("probe-value");
    } finally {
      delete process.env[name];
    }
  });

  test("`exists` is a real filesystem probe", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-sqlite-runtime-"));
    try {
      const present = join(dir, "present.dylib");
      writeFileSync(present, "");
      expect(DEFAULT_FULL_SQLITE_DEPS.exists(present)).toBe(true);
      expect(DEFAULT_FULL_SQLITE_DEPS.exists(join(dir, "absent.dylib"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("`warn` writes one line to stderr; `debug` is silent unless NIMBUS_LOG_LEVEL asks", () => {
    // stderr, not pino: see writeStderr's own note on why (a 140x bundle blow-up in the
    // binary-embedded query-guard worker).
    const original = process.stderr.write.bind(process.stderr);
    const seen: string[] = [];
    process.stderr.write = ((chunk: unknown): boolean => {
      seen.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    const level = process.env["NIMBUS_LOG_LEVEL"];
    try {
      delete process.env["NIMBUS_LOG_LEVEL"];
      DEFAULT_FULL_SQLITE_DEPS.warn({ candidates: ["/a"] }, "no full SQLite");
      DEFAULT_FULL_SQLITE_DEPS.debug({}, "suppressed at the default level");
      expect(seen).toHaveLength(1);
      expect(seen[0]).toBe('nimbus: sqlite-runtime: no full SQLite {"candidates":["/a"]}\n');

      process.env["NIMBUS_LOG_LEVEL"] = "debug";
      DEFAULT_FULL_SQLITE_DEPS.debug({}, "now visible");
      expect(seen).toHaveLength(2);
      expect(seen[1]).toBe("nimbus [debug]: sqlite-runtime: now visible\n");
    } finally {
      process.stderr.write = original;
      if (level === undefined) delete process.env["NIMBUS_LOG_LEVEL"];
      else process.env["NIMBUS_LOG_LEVEL"] = level;
    }
  });

  test("`probeExtensionLoad` falls back to the sidecar when NPM resolution fails", () => {
    // The regression this closes. `sqlite-vec`'s getLoadablePath() is `import.meta.resolve`, which
    // the worker pre-bundler inlines verbatim, so inside a COMPILED binary it resolves against
    // Bun's virtual root and always throws. With only that branch, a healthy compiled macOS
    // install — Homebrew SQLite present, semantic search working — warned "semantic search is
    // unproven" on every boot from the embedding worker, while `nimbus doctor` said [ok].
    //
    // The production fallback looks beside `process.execPath`, which a test cannot write to, so
    // this drives the same two-candidate ORDER through installFullSqlite's injected probe and
    // pins the contract the fallback exists to satisfy: a resolvable extension anywhere means
    // "works" and debug, and only NO candidate at all means "unverified" and warn.
    const resolvable = makeDeps({
      existing: [DARWIN_SQLITE_CANDIDATES[0] as string],
      setCustomSQLite: (): boolean => false,
      probe: "works",
    });
    expect(installFullSqlite(resolvable.deps).state).toBe("rejected");
    expect(resolvable.calls.warn).toEqual([]);

    const none = makeDeps({
      existing: [DARWIN_SQLITE_CANDIDATES[0] as string],
      setCustomSQLite: (): boolean => false,
      probe: "unverified",
    });
    expect(installFullSqlite(none.deps).state).toBe("unverified");
    expect(none.calls.warn).toHaveLength(1);
  });

  test("neither anomalous state points the reader at `nimbus doctor`", () => {
    // Only the MAIN realm's status reaches diag.snapshot, so a Worker realm in either state warns
    // to stderr while doctor prints whatever the main realm found — on a healthy install, [ok].
    // Naming a surface that will disagree is worse than naming none.
    for (const probe of ["broken", "unverified"] as const) {
      const { deps, calls } = makeDeps({
        existing: [DARWIN_SQLITE_CANDIDATES[0] as string],
        setCustomSQLite: (): boolean => false,
        probe,
      });
      installFullSqlite(deps);
      expect(calls.warn).toHaveLength(1);
      expect(calls.warn[0]).not.toContain("nimbus doctor");
    }
  });

  test("`probeExtensionLoad` agrees with whether sqlite-vec really loads on this host", () => {
    // A real cross-check, not a shape assertion: determine loadability independently, the way
    // reindex-vector-erasure.test.ts's canary does, and require the production probe to agree.
    // On Linux and Windows CI, where sqlite-vec does load, this pins the probe's POSITIVE answer —
    // without which "works" could be returned for any reason at all.
    let loadableHere: boolean;
    const control = new Database(":memory:");
    try {
      loadSqliteVec(control);
      control.query("SELECT vec_version()").get();
      loadableHere = true;
    } catch {
      loadableHere = false;
    } finally {
      control.close();
    }

    const answer = DEFAULT_FULL_SQLITE_DEPS.probeExtensionLoad();
    if (loadableHere) {
      expect(answer).toBe("works");
    } else {
      // Which of the two negatives depends on whether the FILE resolved, which this control cannot
      // separate — but it must not claim success.
      expect(["broken", "unverified"]).toContain(answer);
    }
  });

  test("`setCustomSQLite` is bound to Bun's own static, not re-implemented", () => {
    // Deliberately NOT invoked: it loads a shared library into the process and can only run once.
    // What is worth pinning is that the binding exists and takes a path.
    expect(typeof DEFAULT_FULL_SQLITE_DEPS.setCustomSQLite).toBe("function");
    expect(DEFAULT_FULL_SQLITE_DEPS.setCustomSQLite).toHaveLength(1);
  });
});

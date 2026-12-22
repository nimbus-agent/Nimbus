import { describe, expect, test } from "bun:test";

import {
  bundledSqlitePath,
  DARWIN_SQLITE_CANDIDATES,
  ensureFullSqlite,
  fullSqliteCandidates,
  installFullSqlite,
  resetFullSqliteCacheForTest,
  SQLITE_PATH_ENV,
} from "./sqlite-runtime.ts";
import { EXEC, makeDeps } from "./testing/sqlite-runtime.test-helpers.ts";

describe("fullSqliteCandidates", () => {
  test("is empty off darwin, on every non-darwin platform", () => {
    for (const p of ["win32", "linux", "freebsd"] as const) {
      expect(fullSqliteCandidates(p, () => "/anything", EXEC)).toEqual([]);
    }
  });

  test("on darwin, Apple Silicon before Intel", () => {
    const homebrew = fullSqliteCandidates("darwin", () => undefined, EXEC).slice(1);
    expect(homebrew).toEqual([...DARWIN_SQLITE_CANDIDATES]);
    expect(DARWIN_SQLITE_CANDIDATES[0]).toContain("/opt/homebrew/");
    expect(DARWIN_SQLITE_CANDIDATES[1]).toContain("/usr/local/");
  });

  test(`${SQLITE_PATH_ENV} takes precedence over both Homebrew prefixes`, () => {
    const got = fullSqliteCandidates(
      "darwin",
      (n) => (n === SQLITE_PATH_ENV ? "/custom/libsqlite3.dylib" : undefined),
      EXEC,
    );
    expect(got[0]).toBe("/custom/libsqlite3.dylib");
    expect(got).toHaveLength(DARWIN_SQLITE_CANDIDATES.length + 2);
  });

  test("a blank or whitespace override is ignored, not treated as a path", () => {
    for (const v of ["", "   "]) {
      expect(fullSqliteCandidates("darwin", () => v, EXEC).slice(1)).toEqual([
        ...DARWIN_SQLITE_CANDIDATES,
      ]);
    }
  });

  test("a padded override is trimmed", () => {
    expect(fullSqliteCandidates("darwin", () => "  /padded.dylib  ", EXEC)[0]).toBe(
      "/padded.dylib",
    );
  });

  test("the library bundled beside the binary comes before both Homebrew prefixes", () => {
    // The one we ship is the one CI tested. A stale or differently-configured Homebrew build must
    // not shadow it — that is the whole reason this entry is ordered ahead of them rather than
    // appended as a last resort.
    const got = fullSqliteCandidates("darwin", () => undefined, EXEC);
    expect(got[0]).toBe("/Applications/nimbus/bin/libsqlite3.dylib");
    expect(got.slice(1)).toEqual([...DARWIN_SQLITE_CANDIDATES]);
  });

  test(`${SQLITE_PATH_ENV} still outranks the bundled library`, () => {
    const got = fullSqliteCandidates(
      "darwin",
      (n) => (n === SQLITE_PATH_ENV ? "/custom/libsqlite3.dylib" : undefined),
      EXEC,
    );
    expect(got[0]).toBe("/custom/libsqlite3.dylib");
    expect(got[1]).toBe(bundledSqlitePath(EXEC, "darwin"));
  });

  test("off darwin the bundled entry is absent too, not merely the Homebrew ones", () => {
    for (const p of ["win32", "linux"] as const) {
      expect(fullSqliteCandidates(p, () => undefined, EXEC)).toEqual([]);
    }
  });
});

describe("bundledSqlitePath", () => {
  test("sits beside the executable, exactly as the vec0 sidecar does", () => {
    expect(bundledSqlitePath("/Applications/nimbus/bin/nimbus-gateway", "darwin")).toBe(
      "/Applications/nimbus/bin/libsqlite3.dylib",
    );
  });
});

describe("installFullSqlite — off darwin", () => {
  test.each(["win32", "linux"] as const)(
    "%s is a silent no-op that touches nothing",
    (platform) => {
      // The whole-file claim in the brief: this change must be provably inert on the two platforms
      // where sqlite-vec already works. No setCustomSQLite call, no filesystem probe, no log line.
      const { deps, calls } = makeDeps({
        platform,
        exists: (): boolean => {
          throw new Error("must not probe the filesystem off darwin");
        },
        setCustomSQLite: (): boolean => {
          throw new Error("must not call setCustomSQLite off darwin");
        },
        probeExtensionLoad: (): never => {
          throw new Error("must not probe extension loading off darwin");
        },
      });
      const status = installFullSqlite(deps);
      expect(status.state).toBe("not-applicable");
      expect(status.path).toBeNull();
      expect(status.candidates).toEqual([]);
      expect(calls.warn).toEqual([]);
      expect(calls.debug).toEqual([]);
    },
  );
});

describe("installFullSqlite — darwin", () => {
  test("installs the first candidate that exists", () => {
    const { deps, calls } = makeDeps({ existing: [DARWIN_SQLITE_CANDIDATES[1] as string] });
    const status = installFullSqlite(deps);
    expect(status.state).toBe("installed");
    expect(status.path).toBe(DARWIN_SQLITE_CANDIDATES[1] as string);
    expect(calls.set).toEqual([DARWIN_SQLITE_CANDIDATES[1] as string]);
    expect(calls.warn).toEqual([]);
  });

  test("prefers the override over an existing Homebrew library", () => {
    const { deps, calls } = makeDeps({
      env: (n) => (n === SQLITE_PATH_ENV ? "/custom.dylib" : undefined),
      existing: ["/custom.dylib", DARWIN_SQLITE_CANDIDATES[0] as string],
    });
    expect(installFullSqlite(deps).path).toBe("/custom.dylib");
    expect(calls.set).toEqual(["/custom.dylib"]);
  });

  test("skips a candidate that does not exist rather than handing it to setCustomSQLite", () => {
    // Bun's setCustomSQLite throws on a bad path, and throwing at boot is worse than degrading.
    const { deps, calls } = makeDeps({
      env: (n) => (n === SQLITE_PATH_ENV ? "/absent.dylib" : undefined),
      existing: [DARWIN_SQLITE_CANDIDATES[0] as string],
    });
    expect(installFullSqlite(deps).path).toBe(DARWIN_SQLITE_CANDIDATES[0] as string);
    expect(calls.set).not.toContain("/absent.dylib");
  });

  test("no candidate exists: WARNS (not debug), names the remedy, and does not throw", () => {
    const { deps, calls } = makeDeps({ existing: [] });
    const status = installFullSqlite(deps);
    expect(status.state).toBe("not-found");
    expect(status.path).toBeNull();
    expect(calls.set).toEqual([]);
    // The level is the point of the whole change: a debug line is what hid this for five weeks.
    expect(calls.warn).toHaveLength(1);
    expect(calls.debug).toEqual([]);
    const msg = calls.warn[0] as string;
    expect(msg).toContain("brew install sqlite");
    expect(msg).toContain(SQLITE_PATH_ENV);
    expect(status.detail).toBe(msg);
  });

  test("setCustomSQLite throwing is caught and warned, never propagated", () => {
    const { deps, calls } = makeDeps({
      existing: [DARWIN_SQLITE_CANDIDATES[0] as string],
      setCustomSQLite: (): boolean => {
        throw new Error("dlopen failed");
      },
    });
    const status = installFullSqlite(deps);
    expect(status.state).toBe("error");
    expect(status.path).toBe(DARWIN_SQLITE_CANDIDATES[0] as string);
    expect(calls.warn).toHaveLength(1);
    expect(calls.warn[0]).toContain("dlopen failed");
  });

  test("a non-Error throw is stringified rather than dropped", () => {
    const { deps, calls } = makeDeps({
      existing: [DARWIN_SQLITE_CANDIDATES[0] as string],
      setCustomSQLite: (): boolean => {
        // eslint-disable-next-line no-throw-literal -- exercising the String(e) branch
        throw "not an Error";
      },
    });
    expect(installFullSqlite(deps).state).toBe("error");
    expect(calls.warn[0]).toContain("not an Error");
  });

  // The discriminator. `false` from setCustomSQLite covers two outcomes with opposite
  // consequences, and Bun documents nothing about the return value — so the level is decided by a
  // measurement, never by the charitable reading. Logging an indistinguishable state at `debug`
  // is precisely what hid issue #1029 for five weeks.
  test("false + probe says extensions WORK: benign, debug, state `rejected`", () => {
    const { deps, calls } = makeDeps({
      existing: [DARWIN_SQLITE_CANDIDATES[0] as string],
      setCustomSQLite: (): boolean => false,
      probe: "works",
    });
    const status = installFullSqlite(deps);
    expect(status.state).toBe("rejected");
    expect(calls.probes).toBe(1);
    expect(calls.warn).toEqual([]);
    expect(calls.debug).toHaveLength(1);
    expect(status.detail).toContain("CAN still load SQLite extensions");
  });

  test("false + probe says extensions are BROKEN: WARNS, state `no-extensions`", () => {
    const { deps, calls } = makeDeps({
      existing: [DARWIN_SQLITE_CANDIDATES[0] as string],
      setCustomSQLite: (): boolean => false,
      probe: "broken",
    });
    const status = installFullSqlite(deps);
    expect(status.state).toBe("no-extensions");
    expect(calls.debug).toEqual([]);
    expect(calls.warn).toHaveLength(1);
    expect(calls.warn[0]).toContain("CANNOT load SQLite extensions");
    // Names the consequence, not just the mechanism.
    expect(calls.warn[0]).toContain("Semantic search is off for this run");
  });

  test("false + probe could not run: WARNS, state `unverified` — never assumed benign", () => {
    // The safe direction when we cannot tell. A warning the operator did not need beats a silence
    // they did.
    const { deps, calls } = makeDeps({
      existing: [DARWIN_SQLITE_CANDIDATES[0] as string],
      setCustomSQLite: (): boolean => false,
      probe: "unverified",
    });
    const status = installFullSqlite(deps);
    expect(status.state).toBe("unverified");
    expect(calls.debug).toEqual([]);
    expect(calls.warn).toHaveLength(1);
    expect(calls.warn[0]).toContain("could not be determined");
  });

  // Bun 1.3's darwin `setCustomSQLite` NEVER returns false: it returns true or THROWS, and the
  // throw below is what every realm after the first gets, because the loaded-library handle is
  // process-global (`sqlite3_handle` in Bun's `JSSQLStatement.cpp`). So on a HEALTHY macOS boot
  // the embedding-worker realm lands here — and before this case existed it was reported as
  // `error` at warn, on every boot (CI job 112973084399, macos-14 install smoke). The throw is
  // exactly as ambiguous as `false` was, so it must go through the same measurement.
  const BUN_ALREADY_LOADED =
    "SQLite already loaded\nThis function can only be called before SQLite has been loaded and " +
    "exactly once. SQLite auto-loads when the first time you open a Database.";

  test("Bun's 'SQLite already loaded' throw + probe WORKS: benign, debug, state `rejected`", () => {
    const { deps, calls } = makeDeps({
      existing: [DARWIN_SQLITE_CANDIDATES[0] as string],
      setCustomSQLite: (): boolean => {
        throw new Error(BUN_ALREADY_LOADED);
      },
      probe: "works",
    });
    const status = installFullSqlite(deps);
    expect(status.state).toBe("rejected");
    expect(calls.probes).toBe(1);
    expect(calls.warn).toEqual([]);
    expect(calls.debug).toHaveLength(1);
    expect(status.detail).toContain("CAN still load SQLite extensions");
  });

  test("Bun's 'SQLite already loaded' throw + probe BROKEN: WARNS, state `no-extensions`", () => {
    const { deps, calls } = makeDeps({
      existing: [DARWIN_SQLITE_CANDIDATES[0] as string],
      setCustomSQLite: (): boolean => {
        throw new Error(BUN_ALREADY_LOADED);
      },
      probe: "broken",
    });
    const status = installFullSqlite(deps);
    expect(status.state).toBe("no-extensions");
    expect(calls.warn).toHaveLength(1);
    expect(calls.warn[0]).toContain("CANNOT load SQLite extensions");
  });

  test("Bun's 'SQLite already loaded' throw + probe could not run: WARNS, `unverified`", () => {
    const { deps, calls } = makeDeps({
      existing: [DARWIN_SQLITE_CANDIDATES[0] as string],
      setCustomSQLite: (): boolean => {
        throw new Error(BUN_ALREADY_LOADED);
      },
      probe: "unverified",
    });
    expect(installFullSqlite(deps).state).toBe("unverified");
    expect(calls.warn).toHaveLength(1);
  });

  test("any OTHER throw is still `error` and never probed", () => {
    const { deps, calls } = makeDeps({
      existing: [DARWIN_SQLITE_CANDIDATES[0] as string],
      setCustomSQLite: (): boolean => {
        throw new Error("dlopen(/x/libsqlite3.dylib, 0x0001): image not found");
      },
    });
    expect(installFullSqlite(deps).state).toBe("error");
    expect(calls.probes).toBe(0);
  });

  test("the probe runs ONLY after a false return, never on a healthy install", () => {
    const { deps, calls } = makeDeps({ existing: [DARWIN_SQLITE_CANDIDATES[0] as string] });
    expect(installFullSqlite(deps).state).toBe("installed");
    expect(calls.probes).toBe(0);
    // Nor when there is nothing to install in the first place.
    const missing = makeDeps({ existing: [] });
    expect(installFullSqlite(missing.deps).state).toBe("not-found");
    expect(missing.calls.probes).toBe(0);
  });
});

describe("ensureFullSqlite memoisation", () => {
  test("runs its deps once and returns the same status thereafter", () => {
    resetFullSqliteCacheForTest();
    try {
      let calls = 0;
      const { deps } = makeDeps({
        existing: [DARWIN_SQLITE_CANDIDATES[0] as string],
        setCustomSQLite: (): boolean => {
          calls += 1;
          return true;
        },
      });
      const first = ensureFullSqlite(deps);
      const second = ensureFullSqlite(deps);
      expect(calls).toBe(1);
      expect(second).toBe(first);
      expect(first.state).toBe("installed");
    } finally {
      // Restore whatever the preload installed for this process, so a later file that reads the
      // status is not looking at this test's fake.
      resetFullSqliteCacheForTest();
    }
  });

  test("the real, dependency-free call is safe on this host and reports a coherent status", () => {
    resetFullSqliteCacheForTest();
    try {
      const status = ensureFullSqlite();
      if (process.platform === "darwin") {
        expect([
          "installed",
          "not-found",
          "rejected",
          "no-extensions",
          "unverified",
          "error",
        ]).toContain(status.state);
      } else {
        expect(status.state).toBe("not-applicable");
        expect(status.candidates).toEqual([]);
      }
      expect(status.detail.length).toBeGreaterThan(0);
    } finally {
      // Same reason as the test above: leave the memo as this process found it, so a later file
      // reading the status is not looking at whatever this test happened to install.
      resetFullSqliteCacheForTest();
    }
  });
});

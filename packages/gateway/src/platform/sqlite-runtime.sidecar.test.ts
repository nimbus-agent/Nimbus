import { describe, expect, test } from "bun:test";
import {
  DARWIN_SQLITE_CANDIDATES,
  fullSqliteCandidates,
  resolveProbeExtension,
  SQLITE_PATH_ENV,
} from "./sqlite-runtime.ts";

const EXEC = "/Applications/nimbus/bin/nimbus-gateway";

describe("sidecar directories in the macOS lookups", () => {
  const APP_EXEC = "/Applications/Nimbus.app/Contents/MacOS/nimbus-gateway";
  const FRAMEWORKS = "/Applications/Nimbus.app/Contents/Frameworks";
  const noNpm = (): string => {
    throw new Error("no npm");
  };

  test("fullSqliteCandidates lists the .app Frameworks dylib after overrides, before Homebrew", () => {
    const got = fullSqliteCandidates(
      "darwin",
      (n) => (n === SQLITE_PATH_ENV ? "/custom/libsqlite3.dylib" : undefined),
      APP_EXEC,
    );
    expect(got).toEqual([
      "/custom/libsqlite3.dylib",
      "/Applications/Nimbus.app/Contents/MacOS/libsqlite3.dylib",
      `${FRAMEWORKS}/libsqlite3.dylib`,
      ...DARWIN_SQLITE_CANDIDATES,
    ]);
  });

  test("fullSqliteCandidates honours NIMBUS_SIDECAR_DIR", () => {
    const got = fullSqliteCandidates(
      "darwin",
      (n) => (n === "NIMBUS_SIDECAR_DIR" ? "/side" : undefined),
      EXEC,
    );
    expect(got[0]).toBe("/side/libsqlite3.dylib");
  });

  test("resolveProbeExtension finds vec0.dylib in Contents/Frameworks", () => {
    const want = `${FRAMEWORKS}/vec0.dylib`;
    expect(resolveProbeExtension(APP_EXEC, {}, (p) => p === want, noNpm)).toBe(want);
  });

  test("resolveProbeExtension is null when nothing exists", () => {
    expect(resolveProbeExtension(APP_EXEC, {}, () => false, noNpm)).toBeNull();
  });
});

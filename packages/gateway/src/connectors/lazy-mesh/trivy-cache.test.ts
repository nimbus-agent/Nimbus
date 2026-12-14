// The gateway-owned Trivy database cache (T3 + the Task 3.0 outcome): due logic, the lstat walk of a
// download, the two-rename swap, and crash recovery. Real temp directories; no child process.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkDownloadTree,
  classifyEntry,
  installTrivyDatabase,
  recoverTrivyCache,
  trivyDatabaseDue,
  trivyDatabaseState,
  trivyDatabaseValid,
} from "./trivy-cache.ts";
import { DAY, NOW, writeDb } from "./trivy-runner.test-helpers.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nimbus-trivy-cache-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const tagOf = (dir: string): string => readFileSync(join(dir, "trivy.db"), "utf8");

describe("due logic over metadata.json", () => {
  test("missing, malformed, no NextUpdate, a bad date, or past: due; future: not due", () => {
    const cache = join(root, "cache");
    expect(trivyDatabaseDue(cache, NOW)).toBe(true); // missing
    mkdirSync(join(cache, "db"), { recursive: true });
    writeFileSync(join(cache, "db", "trivy.db"), "x");
    writeFileSync(join(cache, "db", "metadata.json"), "{not json");
    expect(trivyDatabaseDue(cache, NOW)).toBe(true);
    writeFileSync(join(cache, "db", "metadata.json"), "null");
    expect(trivyDatabaseDue(cache, NOW)).toBe(true);
    writeFileSync(join(cache, "db", "metadata.json"), JSON.stringify({ Version: 2 }));
    expect(trivyDatabaseDue(cache, NOW)).toBe(true);
    writeDb(join(cache, "db"), "not a date");
    expect(trivyDatabaseDue(cache, NOW)).toBe(true);
    writeDb(join(cache, "db"), NOW - 1);
    expect(trivyDatabaseDue(cache, NOW)).toBe(true);
    writeDb(join(cache, "db"), NOW + DAY);
    expect(trivyDatabaseDue(cache, NOW)).toBe(false);
  });

  test("a valid metadata.json without trivy.db is due and not valid", () => {
    const cache = join(root, "cache");
    writeDb(join(cache, "db"), NOW + DAY);
    rmSync(join(cache, "db", "trivy.db"));
    expect(trivyDatabaseValid(cache)).toBe(false);
    expect(trivyDatabaseDue(cache, NOW)).toBe(true);
  });

  test("a past NextUpdate is still a valid (stale) database", () => {
    const cache = join(root, "cache");
    writeDb(join(cache, "db"), NOW - DAY);
    expect(trivyDatabaseValid(cache)).toBe(true);
  });
});

describe("the download walk", () => {
  const dl = (): string => join(root, "home", "cache");

  test("a clean download passes", () => {
    writeDb(join(dl(), "db"), NOW + DAY);
    expect(checkDownloadTree(dl())).toBeNull();
  });

  test("a symlink anywhere is refused", () => {
    writeDb(join(dl(), "db"), NOW + DAY);
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(dl(), "db", "link"), "junction");
    expect(checkDownloadTree(dl())).toBe("the download contains a symbolic link");
  });

  test("a hard link is refused", () => {
    writeDb(join(dl(), "db"), NOW + DAY);
    linkSync(join(dl(), "db", "trivy.db"), join(root, "outside-link"));
    expect(checkDownloadTree(dl())).toBe("the download contains a hard-linked file");
  });

  test("a device-like entry is refused", () => {
    const fifo = {
      isSymbolicLink: () => false,
      isDirectory: () => false,
      isFile: () => false,
      nlink: 1,
    };
    expect(classifyEntry(fifo)).toBe("special");
    expect(classifyEntry({ ...fifo, isFile: () => true, nlink: 2 })).toBe("hardlink");
    expect(classifyEntry({ ...fifo, isFile: () => true })).toBe("file");
    expect(classifyEntry({ ...fifo, isDirectory: () => true })).toBe("dir");
    expect(classifyEntry({ ...fifo, isSymbolicLink: () => true })).toBe("symlink");
  });

  test("missing trivy.db or a bad metadata.json is refused", () => {
    writeDb(join(dl(), "db"), NOW + DAY);
    rmSync(join(dl(), "db", "trivy.db"));
    expect(checkDownloadTree(dl())).toBe("the download has no valid database");
    writeDb(join(dl(), "db"), "nope");
    expect(checkDownloadTree(dl())).toBe("the download has no valid database");
  });

  test("a policy/ directory in the download is refused (it would disable misconfiguration checks)", () => {
    writeDb(join(dl(), "db"), NOW + DAY);
    mkdirSync(join(dl(), "policy", "content"), { recursive: true });
    expect(checkDownloadTree(dl())).toBe("the download contains a policy directory");
  });

  test("a tree deeper than the bound is refused", () => {
    writeDb(join(dl(), "db"), NOW + DAY);
    mkdirSync(join(dl(), "a", "b", "c", "d", "e", "f", "g", "h", "i"), { recursive: true });
    expect(checkDownloadTree(dl())).toBe("the download is nested too deeply");
  });

  test("an unreadable download root is refused", () => {
    expect(checkDownloadTree(join(root, "absent"))).toBe("the download could not be read");
  });
});

describe("the swap", () => {
  const cache = (): string => join(root, "trivy-cache");
  const dl = (): string => join(root, "home", "cache");

  test("first download: no live db, the new one moves in, no policy/ is created", () => {
    writeDb(join(dl(), "db"), NOW + DAY, "new");
    expect(installTrivyDatabase({ cacheRoot: cache(), downloadDir: dl(), runId: "r1" })).toBeNull();
    expect(tagOf(join(cache(), "db"))).toBe("new");
    expect(existsSync(join(cache(), "policy"))).toBe(false);
    expect(existsSync(join(dl(), "db"))).toBe(false);
  });

  test("replaces a live db and removes the old copy", () => {
    writeDb(join(cache(), "db"), NOW - DAY, "old");
    writeDb(join(dl(), "db"), NOW + DAY, "new");
    expect(installTrivyDatabase({ cacheRoot: cache(), downloadDir: dl(), runId: "r2" })).toBeNull();
    expect(tagOf(join(cache(), "db"))).toBe("new");
    expect(existsSync(join(cache(), "db.old-r2"))).toBe(false);
  });

  test("a refused download leaves the old cache intact", () => {
    writeDb(join(cache(), "db"), NOW - DAY, "old");
    writeDb(join(dl(), "db"), NOW + DAY, "new");
    linkSync(join(dl(), "db", "trivy.db"), join(root, "planted"));
    expect(installTrivyDatabase({ cacheRoot: cache(), downloadDir: dl(), runId: "r3" })).toBe(
      "the download contains a hard-linked file",
    );
    expect(tagOf(join(cache(), "db"))).toBe("old");
  });

  test("a failure between the two renames restores the old db", () => {
    writeDb(join(cache(), "db"), NOW - DAY, "old");
    writeDb(join(dl(), "db"), NOW + DAY, "new");
    let n = 0;
    const rename = (a: string, b: string): void => {
      n++;
      if (n === 2) throw Object.assign(new Error("boom"), { code: "EIO" });
      renameSync(a, b);
    };
    expect(
      installTrivyDatabase({ cacheRoot: cache(), downloadDir: dl(), runId: "r4", rename }),
    ).toBe("the new database could not be moved into place");
    expect(tagOf(join(cache(), "db"))).toBe("old");
    expect(existsSync(join(cache(), "db.old-r4"))).toBe(false);
  });

  test("a failure moving the old db aside leaves it live", () => {
    writeDb(join(cache(), "db"), NOW - DAY, "old");
    writeDb(join(dl(), "db"), NOW + DAY, "new");
    const rename = (): void => {
      throw Object.assign(new Error("nope"), { code: "EIO" });
    };
    expect(
      installTrivyDatabase({ cacheRoot: cache(), downloadDir: dl(), runId: "r5", rename }),
    ).toBe("the old database could not be moved aside");
    expect(tagOf(join(cache(), "db"))).toBe("old");
  });

  test("a Windows sharing error is retried", () => {
    writeDb(join(dl(), "db"), NOW + DAY, "new");
    let n = 0;
    const rename = (a: string, b: string): void => {
      n++;
      if (n === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      renameSync(a, b);
    };
    expect(
      installTrivyDatabase({ cacheRoot: cache(), downloadDir: dl(), runId: "r6", rename }),
    ).toBeNull();
    expect(n).toBe(2);
  });
});

describe("recovery of a crash mid-swap", () => {
  const cache = (): string => join(root, "trivy-cache");

  test("an old copy beside a valid live db is swept", () => {
    writeDb(join(cache(), "db"), NOW + DAY, "live");
    writeDb(join(cache(), "db.old-abc"), NOW - DAY, "old");
    recoverTrivyCache(cache());
    expect(tagOf(join(cache(), "db"))).toBe("live");
    expect(existsSync(join(cache(), "db.old-abc"))).toBe(false);
  });

  test("an old copy with no live db is restored", () => {
    writeDb(join(cache(), "db.old-abc"), NOW - DAY, "old");
    recoverTrivyCache(cache());
    expect(tagOf(join(cache(), "db"))).toBe("old");
    expect(existsSync(join(cache(), "db.old-abc"))).toBe(false);
  });

  test("an old copy beside an invalid live db replaces it", () => {
    mkdirSync(join(cache(), "db"), { recursive: true });
    writeFileSync(join(cache(), "db", "metadata.json"), "{");
    writeDb(join(cache(), "db.old-abc"), NOW - DAY, "old");
    recoverTrivyCache(cache());
    expect(tagOf(join(cache(), "db"))).toBe("old");
  });

  test("an invalid old copy is removed and nothing else changes", () => {
    mkdirSync(join(cache(), "db.old-abc"), { recursive: true });
    mkdirSync(join(cache(), "unrelated"));
    recoverTrivyCache(cache());
    expect(existsSync(join(cache(), "db.old-abc"))).toBe(false);
    expect(existsSync(join(cache(), "db"))).toBe(false);
    expect(existsSync(join(cache(), "unrelated"))).toBe(true);
  });

  test("an old copy holding a symlink is never restored", () => {
    writeDb(join(cache(), "db.old-abc"), NOW - DAY, "old");
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(cache(), "db.old-abc", "l"), "junction");
    recoverTrivyCache(cache());
    expect(existsSync(join(cache(), "db"))).toBe(false);
  });

  test("of two valid old copies, the one with the later NextUpdate is restored", () => {
    // "db.old-aaa" sorts first by name but is the older database.
    writeDb(join(cache(), "db.old-aaa"), NOW - DAY, "older");
    writeDb(join(cache(), "db.old-zzz"), NOW + DAY, "newer");
    recoverTrivyCache(cache());
    expect(tagOf(join(cache(), "db"))).toBe("newer");
    expect(existsSync(join(cache(), "db.old-aaa"))).toBe(false);
    expect(existsSync(join(cache(), "db.old-zzz"))).toBe(false);
  });

  test("a failed restore of the newest copy keeps every copy and restores no older one", () => {
    writeDb(join(cache(), "db.old-aaa"), NOW - DAY, "older");
    writeDb(join(cache(), "db.old-zzz"), NOW + DAY, "newer");
    recoverTrivyCache(cache(), {
      rename: (from) => {
        if (from.endsWith("db.old-zzz")) throw Object.assign(new Error("nope"), { code: "EIO" });
        throw new Error(`unexpected rename of ${from}`);
      },
    });
    expect(existsSync(join(cache(), "db"))).toBe(false);
    expect(tagOf(join(cache(), "db.old-zzz"))).toBe("newer");
    expect(tagOf(join(cache(), "db.old-aaa"))).toBe("older");
  });

  test("an invalid old copy never outranks a valid one", () => {
    mkdirSync(join(cache(), "db.old-aaa"), { recursive: true });
    writeFileSync(join(cache(), "db.old-aaa", "metadata.json"), "{");
    writeDb(join(cache(), "db.old-zzz"), NOW - DAY, "valid");
    recoverTrivyCache(cache());
    expect(tagOf(join(cache(), "db"))).toBe("valid");
    expect(existsSync(join(cache(), "db.old-aaa"))).toBe(false);
  });

  test("a restore whose rename fails leaves the old copy for the next try", () => {
    writeDb(join(cache(), "db.old-abc"), NOW - DAY, "old");
    recoverTrivyCache(cache(), {
      rename: () => {
        throw Object.assign(new Error("nope"), { code: "EIO" });
      },
    });
    expect(tagOf(join(cache(), "db.old-abc"))).toBe("old");
  });

  test("no cache directory: nothing happens", () => {
    expect(() => recoverTrivyCache(join(root, "absent"))).not.toThrow();
  });
});

describe("roots that are links (a symlink, or a junction on Windows) are refused", () => {
  const cache = (): string => join(root, "trivy-cache");
  /** A real directory holding a valid db, standing for the user's own ~/.cache/trivy. */
  const userCache = (): string => {
    const target = join(root, "user-trivy-cache");
    writeDb(join(target, "db"), NOW + DAY, "user");
    return target;
  };
  const link = (target: string, path: string): void => {
    mkdirSync(join(path, ".."), { recursive: true });
    symlinkSync(target, path, "junction");
  };

  test("a download --cache-dir replaced by a link: refused, old cache intact, target untouched", () => {
    writeDb(join(cache(), "db"), NOW - DAY, "old");
    const target = userCache();
    const dl = join(root, "home", "cache");
    link(target, dl);
    expect(checkDownloadTree(dl)).toBe("the download is a link, not a directory");
    expect(installTrivyDatabase({ cacheRoot: cache(), downloadDir: dl, runId: "r7" })).toBe(
      "the download is a link, not a directory",
    );
    expect(tagOf(join(cache(), "db"))).toBe("old");
    expect(tagOf(join(target, "db"))).toBe("user");
  });

  test("a home replaced by a link is refused too", () => {
    const target = join(root, "elsewhere-home");
    writeDb(join(target, "cache", "db"), NOW + DAY, "user");
    const home = join(root, "run", "home");
    link(target, home);
    expect(checkDownloadTree(join(home, "cache"), home)).toBe(
      "the download is a link, not a directory",
    );
    expect(tagOf(join(target, "cache", "db"))).toBe("user");
  });

  test("a download whose db/ is a link is refused by the walk", () => {
    const target = userCache();
    const dl = join(root, "home", "cache");
    mkdirSync(dl, { recursive: true });
    symlinkSync(join(target, "db"), join(dl, "db"), "junction");
    expect(checkDownloadTree(dl)).toBe("the download contains a symbolic link");
  });

  test("a live db that is a link is refused, not valid", () => {
    const target = userCache();
    link(join(target, "db"), join(cache(), "db"));
    expect(trivyDatabaseState(cache())).toEqual({
      state: "refused",
      why: "is a link, not a directory",
    });
    expect(trivyDatabaseValid(cache())).toBe(false);
  });

  test("a hand-placed hard-linked trivy.db is refused, not missing", () => {
    writeDb(join(cache(), "db"), NOW + DAY);
    linkSync(join(cache(), "db", "trivy.db"), join(root, "second-name"));
    expect(trivyDatabaseState(cache())).toEqual({
      state: "refused",
      why: "contains a hard-linked file",
    });
    expect(trivyDatabaseState(join(root, "absent"))).toEqual({ state: "missing" });
  });

  test("recovery never restores a db.old-* link; it removes the link and leaves the target", () => {
    const target = userCache();
    link(join(target, "db"), join(cache(), "db.old-abc"));
    recoverTrivyCache(cache());
    expect(existsSync(join(cache(), "db"))).toBe(false);
    expect(existsSync(join(cache(), "db.old-abc"))).toBe(false);
    expect(tagOf(join(target, "db"))).toBe("user");
  });

  test("recovery replaces a live db link with a valid old copy, leaving the link's target", () => {
    const target = userCache();
    link(join(target, "db"), join(cache(), "db"));
    writeDb(join(cache(), "db.old-abc"), NOW - DAY, "old");
    recoverTrivyCache(cache());
    expect(tagOf(join(cache(), "db"))).toBe("old");
    expect(tagOf(join(target, "db"))).toBe("user");
  });

  test("the swap moves a live db link aside and removes only the link", () => {
    const target = userCache();
    link(join(target, "db"), join(cache(), "db"));
    const dl = join(root, "home", "cache");
    writeDb(join(dl, "db"), NOW + DAY, "new");
    expect(installTrivyDatabase({ cacheRoot: cache(), downloadDir: dl, runId: "r8" })).toBeNull();
    expect(tagOf(join(cache(), "db"))).toBe("new");
    expect(tagOf(join(target, "db"))).toBe("user");
  });
});

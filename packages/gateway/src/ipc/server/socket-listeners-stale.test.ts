import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";

import { removeStaleUnixSocketIfPresent } from "./socket-listeners.ts";

describe("removeStaleUnixSocketIfPresent", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "nimbus-sock-stale-"));
  });

  afterEach(() => {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* best-effort */
    }
  });

  test("is a no-op when path does not exist", async () => {
    const p = join(tmpDir, "nope.sock");
    expect(existsSync(p)).toBe(false);
    await removeStaleUnixSocketIfPresent(p);
    expect(existsSync(p)).toBe(false);
  });

  test("unlinks a stale regular file at the listen path", async () => {
    const p = join(tmpDir, "stale.sock");
    writeFileSync(p, "x");
    expect(existsSync(p)).toBe(true);
    await removeStaleUnixSocketIfPresent(p);
    expect(existsSync(p)).toBe(false);
  });

  test("swallows unlink errors silently (path is a directory => EISDIR/EPERM)", async () => {
    const dirPath = join(tmpDir, "dir-as-socket");
    mkdirSync(dirPath);
    expect(existsSync(dirPath)).toBe(true);
    await removeStaleUnixSocketIfPresent(dirPath);
    expect(existsSync(dirPath)).toBe(true);
  });

  test.skipIf(platform() === "win32")(
    "a socket a live listener holds is refused with EADDRINUSE and left in place",
    async () => {
      const p = join(tmpDir, "live.sock");
      const live = net.createServer((s) => s.end());
      await new Promise<void>((resolve) => live.listen(p, resolve));
      try {
        let code: unknown;
        try {
          await removeStaleUnixSocketIfPresent(p);
        } catch (e) {
          code = (e as NodeJS.ErrnoException).code;
        }
        expect(code).toBe("EADDRINUSE");
        expect(existsSync(p)).toBe(true);
        // The live listener still answers.
        await new Promise<void>((resolve, reject) => {
          const c = net.createConnection(p, () => {
            c.destroy();
            resolve();
          });
          c.on("error", reject);
        });
      } finally {
        await new Promise<void>((resolve) => live.close(() => resolve()));
      }
    },
  );

  test("a path the probe cannot classify (no answer in time) is left for the bind to report", async () => {
    const p = join(tmpDir, "hung.sock");
    writeFileSync(p, "");
    await removeStaleUnixSocketIfPresent(p, () => Promise.resolve("unknown"));
    expect(existsSync(p)).toBe(true);
  });
});

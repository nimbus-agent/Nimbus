// The Trivy report read (PR #2430 review): the `lstat` refuses anything but a regular, singly-linked
// file within the cap BEFORE the open (a FIFO would block the gateway's synchronous open), and the fd
// is re-checked after it (the same dev/ino as the `lstat`, a regular file, one link, within the cap).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fstatSync, linkSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTrivyReport } from "./trivy-child.ts";

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nimbus-trivy-report-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function report(name = "report.json", body = '{"ok":1}'): string {
  const path = join(root, name);
  writeFileSync(path, body);
  return path;
}

describe("readTrivyReport refuses before it opens", () => {
  test.skipIf(process.platform === "win32")(
    "a FIFO at the report path is refused at once, without blocking on the open",
    () => {
      const fifo = join(root, "report.json");
      const made = Bun.spawnSync(["mkfifo", fifo], { stdout: "ignore", stderr: "ignore" });
      expect(made.exitCode).toBe(0);
      expect(statSync(fifo).isFIFO()).toBe(true);
      const started = Date.now();
      expect(readTrivyReport(fifo, 1024)).toEqual({
        ok: false,
        reason: "Trivy's report is not a regular file",
      });
      expect(Date.now() - started).toBeLessThan(2_000);
    },
  );

  test("a hard-linked report is refused on the lstat", () => {
    const path = report();
    linkSync(path, join(root, "other.json"));
    expect(readTrivyReport(path, 1024)).toEqual({
      ok: false,
      reason: "Trivy's report is a hard link",
    });
  });

  test("a report over the cap is refused on the lstat", () => {
    const path = report("report.json", `{"x":"${"a".repeat(200)}"}`);
    expect(readTrivyReport(path, 64)).toEqual({ ok: false, reason: "Trivy's report is too large" });
  });

  test("a directory or a missing path is refused", () => {
    expect(readTrivyReport(root, 1024).ok).toBe(false);
    expect(readTrivyReport(join(root, "absent.json"), 1024)).toEqual({
      ok: false,
      reason: "Trivy wrote no report",
    });
  });
});

describe("readTrivyReport re-checks the fd it opened", () => {
  test("a file swapped between the lstat and the open (another inode) is refused", () => {
    const path = report();
    const swapped = {
      fstat: (fd: number) => {
        const s = fstatSync(fd, { bigint: true });
        return { isFile: () => true, nlink: 1n, size: s.size, dev: s.dev, ino: s.ino + 1n };
      },
    };
    expect(readTrivyReport(path, 1024, swapped)).toEqual({
      ok: false,
      reason: "Trivy's report changed while it was opened",
    });
    const otherDevice = {
      fstat: (fd: number) => {
        const s = fstatSync(fd, { bigint: true });
        return { isFile: () => true, nlink: 1n, size: s.size, dev: s.dev + 1n, ino: s.ino };
      },
    };
    expect(readTrivyReport(path, 1024, otherDevice).ok).toBe(false);
  });

  test("the same file passes and is parsed", () => {
    expect(readTrivyReport(report(), 1024)).toEqual({ ok: true, report: { ok: 1 } });
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deviceOf,
  downloadSpaceRefusal,
  freeBytesOf,
  realExistingPath,
  TRIVY_DOWNLOAD_FREE_BYTES,
} from "./trivy-disk.ts";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "nimbus-trivy-disk-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("realExistingPath / deviceOf", () => {
  test("a path that does not exist yet resolves through its nearest existing ancestor", () => {
    expect(realExistingPath(join(root, "a", "b"))).toBe(realpathSync(root));
    expect(deviceOf(join(root, "a", "b"))).toBe(deviceOf(root));
  });

  test("a linked cache root is measured where the link points", () => {
    const target = join(root, "elsewhere");
    mkdirSync(target);
    const link = join(root, "trivy-cache");
    symlinkSync(target, link, "junction");
    expect(realExistingPath(link)).toBe(realpathSync(target));
  });

  test("where not even a root exists (a missing Windows drive) there is no real path and no device", () => {
    const never = (): boolean => false;
    expect(realExistingPath(join(root, "a"), never)).toBeUndefined();
    expect(deviceOf(join(root, "a"), never)).toBeUndefined();
  });

  test("two directories of one temp volume share a device; freeBytesOf measures it", () => {
    mkdirSync(join(root, "x"));
    expect(deviceOf(join(root, "x"))).toBe(deviceOf(root));
    expect(freeBytesOf(root)).toBeGreaterThan(0);
  });
});

describe("downloadSpaceRefusal", () => {
  const base = {
    cacheRoot: "/c/trivy-cache",
    runRoot: "/c/trivy-runs",
    freeBytes: (): number => TRIVY_DOWNLOAD_FREE_BYTES,
  };

  test("different volumes: refused with both paths named", () => {
    const why = downloadSpaceRefusal({
      ...base,
      device: (p) => (p === base.cacheRoot ? 2 : 1),
    });
    expect(why).toContain("is on a different volume");
    expect(why).toContain(base.cacheRoot);
    expect(why).toContain(base.runRoot);
  });

  test("a device that cannot be read is not a refusal", () => {
    expect(
      downloadSpaceRefusal({ ...base, device: (p) => (p === base.cacheRoot ? undefined : 1) }),
    ).toBeNull();
  });

  test("enough room on one volume is no refusal; too little is", () => {
    const cacheRoot = join(root, "trivy-cache");
    const runRoot = join(root, "trivy-runs");
    const same = { cacheRoot, runRoot, device: (): number => 1 };
    expect(
      downloadSpaceRefusal({ ...same, freeBytes: () => TRIVY_DOWNLOAD_FREE_BYTES }),
    ).toBeNull();
    expect(downloadSpaceRefusal({ ...same, freeBytes: () => undefined })).toBeNull();
    // A cache root with no real path cannot be measured, which does not refuse.
    expect(
      downloadSpaceRefusal({ ...same, freeBytes: () => 1, realPath: () => undefined }),
    ).toBeNull();
    expect(downloadSpaceRefusal({ ...same, freeBytes: () => 1 })).toBe(
      `not enough free disk space for Trivy's database download (about 4 GB is needed on the volume of ${cacheRoot})`,
    );
  });
});

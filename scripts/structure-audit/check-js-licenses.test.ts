import { expect, test } from "bun:test";
import { isAllowed } from "./check-js-licenses.ts";
import { readLockPackages } from "./check-override-drift.ts";
import { REPO_ROOT } from "./lib.ts";

const LGPL_LICENSE = "LGPL-3.0-or-later";
const LIBVIPS_PREFIX = "@img/sharp-libvips-";

test("accepts every locked libvips package at its exact version on any host", () => {
  const packages = readLockPackages(REPO_ROOT);
  if (packages === null) throw new Error("could not read bun.lock packages");

  // Match resolved identities, not dependency range strings or the lockfile keys:
  // nested packages can have a different key from their actual name.
  const resolutions = Object.values(packages).flatMap((entry) => {
    if (!Array.isArray(entry)) return [];
    const resolved: unknown = entry[0];
    return typeof resolved === "string" && resolved.startsWith(LIBVIPS_PREFIX) ? [resolved] : [];
  });
  expect(resolutions.length).toBeGreaterThan(0);

  const unaccepted: string[] = [];
  const unreviewedVersions: string[] = [];
  for (const resolved of resolutions) {
    const separator = resolved.lastIndexOf("@");
    expect(separator).toBeGreaterThan(LIBVIPS_PREFIX.length);
    const name = resolved.slice(0, separator);
    const version = resolved.slice(separator + 1);
    if (!isAllowed([LGPL_LICENSE], name, version)) unaccepted.push(resolved);
    if (isAllowed([LGPL_LICENSE], name, `${version}-unreviewed`)) unreviewedVersions.push(name);
  }
  expect(unaccepted).toEqual([]);
  expect(unreviewedVersions).toEqual([]);
});

test("does not allow LGPL packages outside the reviewed version-pinned exceptions", () => {
  expect(isAllowed([LGPL_LICENSE], "unrelated-lgpl-package", "1.0.0")).toBe(false);
  expect(isAllowed([LGPL_LICENSE], `${LIBVIPS_PREFIX}future-platform`, "1.3.4")).toBe(false);
});

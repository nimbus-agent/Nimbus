import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ALWAYS_BOUND_ROOTS,
  assertHiddenPathsStayHidden,
  exposesHiddenPath,
  hidePathsFromSandbox,
  resetHiddenPathsForTests,
} from "./hidden-paths.ts";
import { buildBwrapArgv, buildForwarderInnerFlags } from "./linux/bwrap-argv.ts";
import type { SandboxPolicy } from "./sandbox-policy.ts";

const policy = (read: string[] = [], write: string[] = []): SandboxPolicy => ({
  id: "test.ext",
  permissions: { network: [], filesystem: { read, write } },
});

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-hidden-")));
  mkdirSync(join(root, "vault"));
  mkdirSync(join(root, "work"));
});
afterEach(() => {
  resetHiddenPathsForTests();
  rmSync(root, { recursive: true, force: true });
});

/** The host side of every bind in a bwrap argument list. */
function boundHostPaths(argv: readonly string[]): string[] {
  return argv.flatMap((a, i) => (/^--(ro-)?bind(-try)?$/.test(a) ? [argv[i + 1] ?? ""] : []));
}

describe("hidden paths", () => {
  test("nothing registered refuses nothing", () => {
    expect(exposesHiddenPath(policy(["/"]), root)).toBeUndefined();
  });

  test("a grant or working directory that is, holds or is inside a hidden path is refused", () => {
    const vault = join(root, "vault");
    const work = join(root, "work");
    hidePathsFromSandbox([vault]);
    expect(exposesHiddenPath(policy([work], [work]), work)).toBeUndefined();
    for (const grant of [vault, root, join(vault, "sealed.json")]) {
      expect(exposesHiddenPath(policy([grant]), work)).toBe(grant);
      expect(exposesHiddenPath(policy([], [grant]), work)).toBe(grant);
      expect(exposesHiddenPath(policy(), grant)).toBe(grant);
    }
    expect(() => assertHiddenPathsStayHidden(policy([root]), work)).toThrow(/refusing to spawn/);
  });

  test("a link to a hidden folder is refused too", () => {
    hidePathsFromSandbox([join(root, "vault")]);
    const link = join(root, "work", "link");
    symlinkSync(join(root, "vault"), link, "junction");
    expect(exposesHiddenPath(policy([link]), join(root, "work"))).toBe(link);
  });

  test("ALWAYS_BOUND_ROOTS covers every host folder bwrap binds for an empty policy", () => {
    // No links, everything there: the view with the most binds.
    const rootLookup = { readlink: () => null, exists: () => true };
    const cwd = "/work/cwd";
    const views = [
      buildBwrapArgv(policy(), { mode: "no-net", cwd, rootLookup }),
      buildForwarderInnerFlags(policy(), cwd),
    ];
    for (const argv of views) {
      for (const host of boundHostPaths(argv)) {
        if (host !== cwd) expect(ALWAYS_BOUND_ROOTS).toContain(host);
      }
    }
    expect(boundHostPaths(views[0] ?? [])).toContain("/etc");
  });
});

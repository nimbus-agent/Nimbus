/**
 * `junit-reports/` is where the test jobs write their results, and the reporting step of each job counts every
 * `junit-*.xml` in it. A result file that is committed there is therefore counted in every job: until December 2026 that
 * was one local run of 518 desktop tests, so the end-to-end job said 574 passed when 56 had run. The folder cannot be in
 * `.gitignore`, because the reporting step skips ignored files.
 */
import { expect, test } from "bun:test";

import { REPO_ROOT } from "../structure-audit/lib.ts";

test("no test result is committed, only the empty folder", () => {
  const git = Bun.spawnSync(["git", "ls-files", "junit-reports"], {
    cwd: REPO_ROOT,
    windowsHide: true,
  });
  expect(git.exitCode).toBe(0);
  expect(git.stdout.toString().trim().split("\n")).toEqual(["junit-reports/.gitkeep"]);
});

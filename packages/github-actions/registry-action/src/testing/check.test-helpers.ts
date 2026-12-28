import { beforeEach } from "bun:test";
import { validatePublish } from "../../../../registry-format/src/index.ts";
import type { CheckDeps } from "../check.ts";
import * as gitTree from "../git-tree.ts";
import { recordingIo, setupRegistryCopies } from "./registry-fixture.test-helpers.ts";
import { git } from "./registry-repo.ts";

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupCheckTests() {
  const copies = setupRegistryCopies("nimbus-registry-check-");
  const { seen, io } = recordingIo();

  let validated: number;

  beforeEach(() => {
    seen.reset();
    validated = 0;
  });

  function deps(): CheckDeps {
    return {
      git: gitTree,
      io,
      tmpdir: () => copies.scratch,
      validate: async (...args) => {
        validated++;
        return validatePublish(...args);
      },
    };
  }

  /**
   * Check out a pull-request branch in the workspace, let `edit` change it, stage everything, then
   * let `staged` adjust the index (a mode change, say) before the commit.
   */
  function openPr(edit: (ws: string) => void, staged?: (ws: string) => void): void {
    git(copies.repo.workspace, "fetch", "-q", "origin");
    git(copies.repo.workspace, "checkout", "-q", "-b", "pr", "origin/main");
    edit(copies.repo.workspace);
    git(copies.repo.workspace, "add", "-A");
    staged?.(copies.repo.workspace);
    git(copies.repo.workspace, "commit", "-q", "--allow-empty", "-m", "pr");
  }

  return {
    get tmp() {
      return copies.tmp;
    },
    get scratch() {
      return copies.scratch;
    },
    get repo() {
      return copies.repo;
    },
    get summaries() {
      return seen.summaries;
    },
    set summaries(value: string[]) {
      seen.summaries = value;
    },
    get logs() {
      return seen.logs;
    },
    get warnings() {
      return seen.warnings;
    },
    get validated() {
      return validated;
    },
    set validated(value: typeof validated) {
      validated = value;
    },
    deps,
    openPr,
  };
}

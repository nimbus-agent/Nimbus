import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validatePublish } from "../../../../registry-format/src/index.ts";
import type { CheckDeps } from "../check.ts";
import * as gitTree from "../git-tree.ts";
import type { ActionIo } from "../report.ts";
import { copyRegistryRepo, git, makeRegistryRepo, type RegistryRepo } from "./registry-repo.ts";

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupCheckTests() {
  // One registry is built per file and copied per test; building one costs ~15 git spawns.
  let templateDir: string;

  let template: RegistryRepo;

  beforeAll(async () => {
    templateDir = mkdtempSync(join(tmpdir(), "nimbus-registry-check-template-"));
    template = await makeRegistryRepo(join(templateDir, "reg"));
  });

  afterAll(() => {
    rmSync(templateDir, { recursive: true, force: true });
  });

  let tmp: string;

  let scratch: string;

  let repo: RegistryRepo;

  let summaries: string[];

  let logs: string[];

  let warnings: string[];

  let validated: number;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nimbus-registry-check-"));
    scratch = join(tmp, "scratch");
    mkdirSync(scratch);
    repo = copyRegistryRepo(template, join(tmp, "reg"));
    summaries = [];
    logs = [];
    warnings = [];
    validated = 0;
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  const io: ActionIo = {
    annotate: (level, msg) => {
      if (level === "warning") warnings.push(msg);
    },
    summary: (md) => void summaries.push(md),
    log: (l) => void logs.push(l),
  };

  function deps(): CheckDeps {
    return {
      git: gitTree,
      io,
      tmpdir: () => scratch,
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
    git(repo.workspace, "fetch", "-q", "origin");
    git(repo.workspace, "checkout", "-q", "-b", "pr", "origin/main");
    edit(repo.workspace);
    git(repo.workspace, "add", "-A");
    staged?.(repo.workspace);
    git(repo.workspace, "commit", "-q", "--allow-empty", "-m", "pr");
  }

  return {
    get tmp() {
      return tmp;
    },
    get scratch() {
      return scratch;
    },
    get repo() {
      return repo;
    },
    get summaries() {
      return summaries;
    },
    set summaries(value: typeof summaries) {
      summaries = value;
    },
    get logs() {
      return logs;
    },
    get warnings() {
      return warnings;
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

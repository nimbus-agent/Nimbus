import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signIndex, validatePublish } from "../../../../registry-format/src/index.ts";
import * as gitTree from "../git-tree.ts";
import type { ActionIo } from "../report.ts";
import { runSign, type SignDeps } from "../sign.ts";
import {
  copyRegistryRepo,
  makeExtension,
  makeRegistryRepo,
  pushMaintainer,
  type RegistryRepo,
  ROOT_KEY_INPUT,
  syncMaintainer,
  writePublish,
} from "./registry-repo.ts";

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupSignTests() {
  // One registry is built per file and copied per test; building one costs ~15 git spawns.
  let templateDir: string;

  let template: RegistryRepo;

  beforeAll(async () => {
    templateDir = mkdtempSync(join(tmpdir(), "nimbus-registry-sign-template-"));
    template = await makeRegistryRepo(join(templateDir, "reg"));
  });

  afterAll(() => {
    rmSync(templateDir, { recursive: true, force: true });
  });

  let tmp: string;

  let scratch: string;

  let repo: RegistryRepo;

  let warnings: string[];

  let summaries: string[];

  let validated: number;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nimbus-registry-sign-"));
    scratch = join(tmp, "scratch");
    mkdirSync(scratch);
    repo = copyRegistryRepo(template, join(tmp, "reg"));
    warnings = [];
    summaries = [];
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
    log: () => {},
  };

  function deps(extra: Partial<SignDeps> = {}): SignDeps {
    return {
      git: gitTree,
      io,
      tmpdir: () => scratch,
      sign: signIndex,
      validate: async (...args) => {
        validated++;
        return validatePublish(...args);
      },
      ...extra,
    };
  }

  const sign = (extra: Partial<SignDeps> = {}, rootKey = ROOT_KEY_INPUT): Promise<void> =>
    runSign({ workspace: repo.workspace, rootKey }, deps(extra));

  async function mergePublish(o: Parameters<typeof makeExtension>[1] = {}): Promise<void> {
    syncMaintainer(repo, "main");
    writePublish(repo.maintainer, await makeExtension(scratch, o));
    pushMaintainer(repo, "main", "merge publish");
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
    get warnings() {
      return warnings;
    },
    set warnings(value: typeof warnings) {
      warnings = value;
    },
    get summaries() {
      return summaries;
    },
    set summaries(value: typeof summaries) {
      summaries = value;
    },
    get validated() {
      return validated;
    },
    set validated(value: typeof validated) {
      validated = value;
    },
    deps,
    sign,
    mergePublish,
  };
}

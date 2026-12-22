/** A registry per test file, copied per test, and an `ActionIo` that records what it is told. */

import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActionIo } from "../report.ts";
import { copyRegistryRepo, makeRegistryRepo, type RegistryRepo } from "./registry-repo.ts";

/**
 * Registers the hooks that give every test its own temp dir, scratch dir and copy of one template
 * registry (building one costs ~15 git spawns, so a file builds it once). `prepare` adds to the
 * template before it is first copied.
 */
export function setupRegistryCopies(
  prefix: string,
  prepare?: (template: RegistryRepo, templateDir: string) => Promise<void>,
) {
  let templateDir: string;
  let template: RegistryRepo;
  let tmp: string;
  let scratch: string;
  let repo: RegistryRepo;

  beforeAll(async () => {
    templateDir = mkdtempSync(join(tmpdir(), `${prefix}template-`));
    template = await makeRegistryRepo(join(templateDir, "reg"));
    await prepare?.(template, templateDir);
  });

  afterAll(() => {
    rmSync(templateDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), prefix));
    scratch = join(tmp, "scratch");
    mkdirSync(scratch);
    repo = copyRegistryRepo(template, join(tmp, "reg"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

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
    set repo(value: RegistryRepo) {
      repo = value;
    },
  };
}

/** Collects warnings, summaries and log lines; `reset` empties them between tests. */
export function recordingIo() {
  const seen = {
    warnings: [] as string[],
    summaries: [] as string[],
    logs: [] as string[],
    reset(): void {
      seen.warnings = [];
      seen.summaries = [];
      seen.logs = [];
    },
  };
  const io: ActionIo = {
    annotate: (level, msg) => {
      if (level === "warning") seen.warnings.push(msg);
    },
    summary: (md) => void seen.summaries.push(md),
    log: (line) => void seen.logs.push(line),
  };
  return { seen, io };
}

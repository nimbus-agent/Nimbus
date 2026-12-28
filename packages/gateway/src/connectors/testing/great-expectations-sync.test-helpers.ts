import { afterEach } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGreatExpectationsSyncable } from "../great-expectations-sync.ts";

const NO_OP_MCP = async (): Promise<void> => {};

export function makeSyncable() {
  return createGreatExpectationsSyncable({ ensureGreatExpectationsMcpRunning: NO_OP_MCP });
}

/** Write a JSON fixture to a temp file. Returns the dir path. */
export async function makeTmpDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "gx-test-"));
}

export async function writeJson(dir: string, name: string, data: unknown): Promise<string> {
  const p = join(dir, name);
  await writeFile(p, JSON.stringify(data), "utf8");
  return p;
}

/** Minimal valid GX artefact with one result entry. */
export function makeArtefact(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    meta: {
      expectation_suite_name: "my_suite",
      batch_id: "batch-abc",
      run_id: "run-123",
      run_time: "2026-05-01T10:00:00.000Z",
    },
    statistics: { success_percent: 100 },
    results: [
      {
        expectation_config: {
          expectation_type: "expect_column_to_exist",
          kwargs: { column: "id" },
        },
        success: true,
        result: { element_count: 100, observed_value: 100 },
      },
    ],
    ...overrides,
  };
}

/** The state and hooks each file's "great-expectations-sync" block starts with. Call it once, first in the block. */
export function setupGreatExpectationsSync() {
  const tmpDirs: string[] = [];

  afterEach(async () => {
    for (const d of tmpDirs.splice(0)) {
      await rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  return { tmpDirs };
}

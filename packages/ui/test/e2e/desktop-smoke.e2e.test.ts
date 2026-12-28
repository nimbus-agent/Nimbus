import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  checkDesktopBundle,
  spawnProgram,
} from "../../../../scripts/desktop/check-desktop-bundle.ts";

const RELEASE_DIR = join(import.meta.dir, "..", "..", "src-tauri", "target", "release");

// In CI the job has just built the app, so a missing build fails there instead of skipping.
const skip = process.env["CI"] !== "true" && !existsSync(join(RELEASE_DIR, "bundle"));
if (skip) {
  console.log(
    "desktop smoke skipped: no desktop build here (`bun run desktop:stage -- --dev`, then `bunx tauri build` in packages/ui)",
  );
}

test.skipIf(skip)(
  "the built desktop app holds every sidecar, and its CLI and gateway run",
  async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), "nimbus-desktop-smoke-"));
    try {
      const problems = await checkDesktopBundle({
        releaseDir: RELEASE_DIR,
        platform: process.platform,
        scratchDir,
        run: spawnProgram,
      });
      expect(problems).toEqual([]);
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  },
  // Unpacking the Linux packages and two first runs of large binaries.
  300_000,
);

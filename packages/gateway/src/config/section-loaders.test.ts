import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SECTION_LOADERS } from "./section-loaders.ts";

test.each(Object.entries(SECTION_LOADERS))(
  "[%s] reads a directory without a nimbus.toml",
  (_section, load) => {
    const dir = mkdtempSync(join(tmpdir(), "nimbus-loaders-"));
    try {
      expect(() => load(dir)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

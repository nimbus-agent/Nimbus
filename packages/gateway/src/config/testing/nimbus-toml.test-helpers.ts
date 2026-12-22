import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), "nimbus-toml-test-"));
}

export function writeToml(dir: string, content: string, name = "nimbus.toml"): string {
  const p = join(dir, name);
  writeFileSync(p, content, "utf8");
  return p;
}

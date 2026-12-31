// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell `${VAR}` text read from the script, not a JS template.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { REPO_ROOT } from "../structure-audit/lib.ts";

/** `update-e2e.sh` installs Nimbus and deletes its data, so it may only ever run on a CI runner. */
const lines = readFileSync(join(REPO_ROOT, "scripts", "desktop", "update-e2e.sh"), "utf8")
  .split("\n")
  .filter((l) => l !== "" && !l.startsWith("#"));

describe("update-e2e.sh", () => {
  test("refuses anything but a GitHub Actions runner before it does anything", () => {
    expect(lines.slice(0, 2)).toEqual([
      "set -euo pipefail",
      'if [ "${GITHUB_ACTIONS:-}" != "true" ]; then',
    ]);
    expect(lines[3]?.trim()).toBe("exit 2");
  });

  test("the workflow gives it every runner system it knows", () => {
    const workflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "desktop-update-e2e.yml"),
      "utf8",
    );
    for (const os of ["Windows", "macOS", "Linux"]) {
      expect(lines).toContain(`  ${os})`);
      expect(workflow).toContain(`- os: ${os}\n`);
    }
  });
});

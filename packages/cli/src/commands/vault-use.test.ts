import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_DEPS } from "./vault-use.ts";

test("the role's own exit code comes back, and a command that cannot start says so", () => {
  expect(DEFAULT_DEPS.run([process.execPath, "-e", "process.exit(4)"], tmpdir())).toBe(4);
  expect(() => DEFAULT_DEPS.run([join(tmpdir(), "no-such-nimbus-gateway")], undefined)).toThrow(
    /no-such-nimbus-gateway|ENOENT/,
  );
});

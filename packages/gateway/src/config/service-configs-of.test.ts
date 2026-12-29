import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmDirWithRetry } from "../util/rm-dir-with-retry.ts";
import { serviceConfigsOf } from "./service-configs-of.ts";

test("no config dir means no services; a real one is read", () => {
  expect(serviceConfigsOf({}).size).toBe(0);
  const dir = mkdtempSync(join(tmpdir(), "nimbus-svc-"));
  try {
    writeFileSync(
      join(dir, "nimbus.toml"),
      '[ci.service.checkout]\nrepos = ["github:acme/checkout"]\n',
    );
    expect([...serviceConfigsOf({ configDir: dir }).keys()]).toEqual(["checkout"]);
  } finally {
    rmDirWithRetry(dir);
  }
});

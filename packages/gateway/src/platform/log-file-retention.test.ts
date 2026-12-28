import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rmDirWithRetry } from "../../test/helpers/rm-dir-with-retry.ts";
import { gatewayLogBasename } from "./gateway-log-file.ts";
import { pruneLogFiles, startLogFileRetention } from "./log-file-retention.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "nimbus-logs-"));
});
afterEach(() => rmDirWithRetry(dir));

const put = (...names: string[]) => {
  for (const name of names) writeFileSync(join(dir, name), "x");
};

test("daily logs older than 30 days go, everything else stays", () => {
  const kept = [
    "cli-2026-11-28.log",
    "gateway-2026-12-28.log",
    "gateway-2027-01-05.log",
    "gateway-2026-01-01.log.bak",
    "notes-2026-01-01.log",
    "tray.log",
  ];
  put(...kept, "cli-2026-11-27.log", "gateway-2025-12-28.log");
  // A folder with such a name cannot be deleted as a file, and does not end the pass.
  mkdirSync(join(dir, "cli-2026-01-01.log"));
  pruneLogFiles(dir, new Date(2026, 11, 28, 0, 5));
  expect(readdirSync(dir).toSorted()).toEqual([...kept, "cli-2026-01-01.log"].toSorted());
});

test("the gateway deletes them when it starts, and a missing folder is no error", () => {
  put("gateway-2020-01-01.log", gatewayLogBasename());
  startLogFileRetention(dir)();
  expect(readdirSync(dir)).toEqual([gatewayLogBasename()]);
  expect(() => pruneLogFiles(join(dir, "none"), new Date())).not.toThrow();
});

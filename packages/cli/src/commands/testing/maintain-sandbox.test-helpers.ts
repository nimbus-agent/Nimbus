import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A temp dir per test and the captured output of a `maintain` command. Call it once per file. */
export function setupMaintainSandbox(prefix: string) {
  let tmp: string;
  let out: string[];
  let err: string[];

  const io = {
    stdout: (s: string) => void out.push(s),
    stderr: (s: string) => void err.push(s),
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), prefix));
    out = [];
    err = [];
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  return {
    get tmp() {
      return tmp;
    },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
    io,
  };
}

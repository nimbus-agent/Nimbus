// The mocks have to be in place before the command module below is loaded.
import "../../../test/helpers/cli-mocks.ts";

import { afterAll } from "bun:test";
import { captureOutput } from "../../../test/helpers/cli-output.ts";

const indexMod = await import("../index-cmd.ts");
export const { runIndexCmd } = indexMod;

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupIndexCmdTests() {
  const out = captureOutput();

  afterAll(() => {
    out.restore();
  });

  return { out };
}

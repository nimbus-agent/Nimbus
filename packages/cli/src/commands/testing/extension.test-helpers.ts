// The mocks have to be in place before the command module below is loaded.
import "../../../test/helpers/cli-mocks.ts";

import { afterAll } from "bun:test";
import { captureOutput } from "../../../test/helpers/cli-output.ts";

const extensionMod = await import("../extension.ts");
export const {
  fetchSandboxPosture,
  formatEnabledLine,
  formatBlockLines,
  formatRunLine,
  formatExtensionInfoHuman,
  formatExtensionListTable,
  hasFlag,
  printable,
  runExtension,
  runExtensionApprove,
  runExtensionDisable,
  runExtensionEnable,
  runExtensionInfo,
  runExtensionInstall,
  runExtensionKeygen,
  runExtensionList,
  runExtensionRehash,
  runExtensionRemove,
  runExtensionRevoke,
  runExtensionSign,
  runExtensionUpdateWithCaller,
  runExtensionDowngradeWithCaller,
  runExtensionDowngrade,
  runExtensionUpdate,
  rpcTimeoutForExtensionSub,
  stripFlags,
  takeFlagValue,
} = extensionMod;

/**
 * Runs `fn`, collecting what it writes to `process.stderr` and putting `process.exitCode` back: a
 * refusal sets 2, which must not fail the runner. Returns the stderr text.
 */
export async function withProcessExitCode(fn: () => Promise<void>): Promise<string> {
  const prior = process.exitCode;
  const realWrite = process.stderr.write.bind(process.stderr);
  let text = "";
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    text += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    await fn();
  } finally {
    process.stderr.write = realWrite;
    process.exitCode = prior ?? 0;
  }
  return text;
}

// OR-P2-NOTTY: an approval needs stdin AND stdout to be terminals. These tests drive stdout's
// `isTTY` themselves; stdin is a terminal by default here, and the refusal tests turn it off.
export const savedStdinTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");

export const REQ = {
  connector: "github",
  state: "not_connected",
  owner: { kind: "bundled" },
  fix: ["nimbus connector auth github"],
  interactive: false,
  requiredBy: [],
};

/** One test file's own state and hooks. Call it once, at the top of the file. */
export function setupExtensionTests() {
  const out = captureOutput();

  afterAll(() => {
    if (savedStdinTty === undefined) Reflect.deleteProperty(process.stdin, "isTTY");
    else Object.defineProperty(process.stdin, "isTTY", savedStdinTty);
    out.restore();
    // This file redefines process.stdout.isTTY many times via Object.defineProperty.
    // Reset it to the writable non-TTY default so the pollution can't leak into other
    // test files in the combined `bun test packages/cli/src` run (it was breaking the
    // query non-TTY tests on Linux/macOS).
    Object.defineProperty(process.stdout, "isTTY", {
      configurable: true,
      writable: true,
      value: undefined,
    });
  });

  return { out };
}

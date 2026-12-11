// Runs one eval through the eval role's REAL loaders in a fresh Bun process and prints its outcome
// as one marked JSON line on stdout. extension-handshake.e2e spawns this rather than calling
// `defaultEvalRun` in its own process: the whole-repo `test:ci` run shares one process across
// files, and a sibling file's process-global `mock.module("@mastra/mcp")` would replace the real
// client the eval loads (`client.listToolsWithErrors is not a function`), failing the good case and
// letting the bad-hello case fail for the wrong reason.
//
// argv: <packageDir> <sandboxDir>. The child's stderr (the `__nimbus-handshake` role's refusal line
// included) is inherited, so the caller reads it from this process's stderr.
import { defaultEvalRun, REAL_EVAL_LOADERS } from "../../../src/extensions/eval/eval-role.ts";
import { EvalRunError } from "../../../src/extensions/eval/eval-source.ts";

export const HANDSHAKE_EVAL_RESULT_MARKER = "NIMBUS-HANDSHAKE-EVAL-RESULT ";

export type HandshakeEvalDriverResult =
  | { kind: "doc"; doc: unknown }
  | { kind: "error"; code: string | undefined; message: string };

async function main(packageDir: string, sandboxDir: string): Promise<HandshakeEvalDriverResult> {
  try {
    const doc = await defaultEvalRun(
      { packageDir },
      { ...REAL_EVAL_LOADERS, sandboxDir: async () => sandboxDir },
    );
    return { kind: "doc", doc };
  } catch (e) {
    return {
      kind: "error",
      code: e instanceof EvalRunError ? e.code : undefined,
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

if (import.meta.main) {
  const [packageDir, sandboxDir] = process.argv.slice(2);
  if (packageDir === undefined || sandboxDir === undefined) {
    process.stderr.write("usage: handshake-eval-driver.ts <packageDir> <sandboxDir>\n");
    process.exit(2);
  }
  const result = await main(packageDir, sandboxDir);
  // Exit once the line is flushed: an MCP transport left open must not hold the process.
  process.stdout.write(`${HANDSHAKE_EVAL_RESULT_MARKER}${JSON.stringify(result)}\n`, () =>
    process.exit(0),
  );
}

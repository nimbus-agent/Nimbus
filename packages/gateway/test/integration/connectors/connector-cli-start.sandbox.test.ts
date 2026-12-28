import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { rmDirWithRetry } from "../../helpers/rm-dir-with-retry.ts";
import {
  createWrapperTree,
  IS_WIN,
  MISSING,
  READY,
  runThroughWrapper,
} from "../platform/sandbox/sandbox-wrapper-spawn.test-helpers.ts";

/**
 * A connector that works through a command-line tool (`aws`, `az`, `gcloud`, `kubectl`, `terraform`)
 * starts it from inside the sandbox, with the one helper of the pinned connectors package. On Windows
 * Server 2025 a sandboxed process may not open `NUL`, which is what `stdin: "ignore"` does, so before
 * connectors 0.39.4 no such tool started there. This runs that helper in the real sandbox.
 */

const HELPER = resolve(
  import.meta.dir,
  "../../../node_modules/@nimbus-dev/connectors/shared/nimbus-spawn.ts",
);

/** Starts the tool with the package's helper, and once more the way that opens `NUL`. */
const PROBE = `
import { nimbusSpawn } from ${JSON.stringify(HELPER)};
const tool = process.argv.slice(2);
const helper = await nimbusSpawn(tool, {});
let ignoredInput: string;
try {
  const child = Bun.spawn(tool, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  ignoredInput = "exit " + String(await child.exited);
} catch (e) {
  ignoredInput = e instanceof Error ? e.message : String(e);
}
console.log(JSON.stringify({ helper, ignoredInput }));
`;

const { root, work, policy } = createWrapperTree();

/** A tool of the operating system that prints one word. */
const SAYS_HELLO = IS_WIN
  ? [
      join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "cmd.exe"),
      "/d",
      "/c",
      "echo hello",
    ]
  : ["/usr/bin/env", "echo", "hello"];
/** One that reads its input to the end, and so never ends if nobody closes it. */
const READS_ITS_INPUT = IS_WIN
  ? [join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "sort.exe")]
  : ["/usr/bin/env", "cat"];

/** One file with nothing beside it to read; an .exe on Windows, where Bun starts no script in there. */
const program = join(work, IS_WIN ? "probe.exe" : "probe.js");

interface ProbeResult {
  readonly helper: { readonly code: number; readonly stdout: string; readonly stderr: string };
  readonly ignoredInput: string;
}

function inSandbox(tool: readonly string[]): ProbeResult {
  const argv = IS_WIN ? [program, ...tool] : [process.execPath, program, ...tool];
  // Its stderr may hold a notice of the gateway's own; the tool's is in the result.
  const r = runThroughWrapper(policy(), work, argv);
  expect(r.status).toBe(0);
  return JSON.parse(r.stdout) as ProbeResult;
}

afterAll(() => {
  rmDirWithRetry(root); // Windows holds the program that just ran a moment longer
});

// On CI a missing prerequisite fails instead of skipping: the two look the same in a summary.
describe.skipIf(!READY && process.env["CI"] !== "true")("a connector's tool in the sandbox", () => {
  beforeAll(() => {
    const source = join(work, "probe.ts");
    writeFileSync(source, PROBE);
    const how = IS_WIN ? ["--compile"] : ["--target=bun"];
    const built = spawnSync(process.execPath, ["build", ...how, source, `--outfile=${program}`], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (built.status !== 0) throw new Error(`the probe did not build: ${built.stderr}`);
  }, 60_000);

  it("the sandbox can start here", () => {
    expect(MISSING).toBeNull();
  });

  it("starts, and its output comes back", () => {
    const r = inSandbox(SAYS_HELLO);
    expect({ ...r.helper, stdout: r.helper.stdout.trim() }).toEqual({
      code: 0,
      stdout: "hello",
      stderr: "",
    });
    // Differs between Windows versions, so it is shown and not asserted.
    console.info(`a tool with stdin "ignore" in this sandbox: ${r.ignoredInput}`);
  }, 60_000);

  it("reads an empty input, so a tool that asks something ends", () => {
    expect(inSandbox(READS_ITS_INPUT).helper).toEqual({ code: 0, stdout: "", stderr: "" });
  }, 60_000);
});

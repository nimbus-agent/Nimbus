#!/usr/bin/env bun
/**
 * Proves an INSTALLED gateway binary can run approved code: `nimbus exec` and a generated tool both
 * start this same binary with `-e <code>`, and a compiled binary runs that only when told to act as
 * bun. Nothing but a compiled binary can show it, so no unit test does.
 *
 * On Windows and macOS the code goes through the binary's own `__nimbus-sandbox` role, the path a
 * generated tool takes, which also proves the switch reaches the child and not the wrapper. On
 * Linux the runner may have no working bubblewrap, so only the direct start is checked there.
 *
 * Usage: bun scripts/release/inline-code-smoke.ts <path-to-nimbus-gateway>
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const TIMEOUT_MS = 30_000;
const CODE = "console.log('inline-code:' + 6 * 7)";
const EXPECTED = "inline-code:42";

async function run(
  label: string,
  cmd: string[],
  env: Record<string, string | undefined>,
): Promise<boolean> {
  const proc = Bun.spawn(cmd, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), TIMEOUT_MS);
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  const ok = exit === 0 && stdout.trim() === EXPECTED;
  console.log(`${ok ? "ok" : "FAILED"}: ${label}`);
  if (!ok)
    console.error(`exit ${String(exit)}\nstdout: ${stdout}\nstderr: ${stderr.slice(0, 2000)}`);
  return ok;
}

async function main(binaryArg: string): Promise<number> {
  const binary = realpathSync(binaryArg);
  const inline = [binary, "-e", CODE];
  if (!(await run("the binary runs inline code", inline, { ...process.env, BUN_BE_BUN: "1" }))) {
    return 1;
  }
  if (process.platform === "linux") return 0;
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "nimbus-inline-smoke-")));
  try {
    const policy = {
      id: "inline-code-smoke",
      permissions: { network: [], filesystem: { read: [dirname(binary)], write: [] } },
    };
    const env = {
      ...process.env,
      NIMBUS_SANDBOX_POLICY_JSON: JSON.stringify(policy),
      NIMBUS_SANDBOX_CWD: cwd,
    };
    const wrapped = [binary, "__nimbus-sandbox", ...inline];
    return (await run("the sandbox wrapper runs inline code", wrapped, env)) ? 0 : 1;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const binaryArg = process.argv[2];
if (binaryArg === undefined) {
  console.error("usage: bun scripts/release/inline-code-smoke.ts <path-to-nimbus-gateway>");
  process.exit(2);
}
process.exit(await main(binaryArg));
